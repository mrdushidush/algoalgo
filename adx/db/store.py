"""Postgres + TimescaleDB: blocks, swaps, pools, assets, ticks (and the
candles over them) and the cursors.

Every write of rounds is one transaction that also moves the writer's
cursor, so what is stored and where a writer resumes always agree. Inserts
are idempotent (a round written twice is stored once), so the follower and
a backfill may overlap.
"""

import logging
import time
from bisect import bisect_left
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import asyncpg

from adx.decode.swap import Swap
from adx.market.assets import Asset
from adx.market.pools import Pool
from adx.market.ticks import Tick
from adx.pipeline import BlockData

log = logging.getLogger(__name__)

SCHEMA = Path(__file__).with_name("schema.sql")

FOLLOW = "follow"
BACKFILL = "backfill"

# Candle intervals (seconds) and their continuous aggregates, finest first:
# each is built on the one before it.
CANDLES = {60: "candles_1m", 300: "candles_5m", 3600: "candles_1h", 86400: "candles_1d"}
# How far back the candle before a chart's first is looked for before the
# whole history is (Store._with_prior): this many candles, at least a day.
PRIOR_CANDLES = 30


def _dt(ts: int) -> datetime:
    return datetime.fromtimestamp(ts, UTC)


def _num(v: int | None) -> Decimal | None:
    # uint64 doesn't fit bigint; numeric(20, 0) holds it exactly.
    return None if v is None else Decimal(v)


@dataclass(frozen=True)
class Cursor:
    round: int
    target: int | None
    updated: datetime


@dataclass(frozen=True)
class BlockRow:
    round: int
    ts: int
    txns: int
    swaps: int


@dataclass(frozen=True)
class Bounds:
    first: int
    last: int
    blocks: int


class Busy(Exception):
    """The API's reads are all taken, or one ran past its time: try later."""


class Store:
    """`_pool` takes the writes and the tools' reads; `reader`, a pool of
    its own, takes the public API's reads, so a flood of those can't hold
    up the follower: few connections, a short wait for one, and a
    statement timeout."""

    READERS = 2
    READ_WAIT = 2.0          # seconds to wait for a free reader
    READ_TIMEOUT_MS = 3000   # Postgres statement_timeout on the readers

    def __init__(self, pool: asyncpg.Pool, reader: asyncpg.Pool | None = None):
        self._pool = pool
        self.reader = reader or pool

    @classmethod
    async def open(cls, dsn: str, max_size: int = 4, read_only: bool = False,
                   migrate: bool = True) -> "Store":
        """`read_only`: no migration, and every session refuses writes (a
        check run against a live database from elsewhere). `migrate=False`:
        the schema is left as the server's app made it (a writer elsewhere)."""
        ro = {"default_transaction_read_only": "on"} if read_only else {}
        pool = await asyncpg.create_pool(dsn, min_size=1, max_size=max_size,
                                         command_timeout=120, server_settings=ro or None)
        reader = await asyncpg.create_pool(
            dsn, min_size=0, max_size=cls.READERS, command_timeout=10,
            server_settings={"statement_timeout": str(cls.READ_TIMEOUT_MS), **ro})
        store = cls(pool, reader)
        if migrate and not read_only:
            await store.migrate()
        return store

    async def close(self) -> None:
        if self.reader is not self._pool:
            await self.reader.close()
        await self._pool.close()

    async def read(self, query: str, *args) -> list:
        """One public read on the readers. Raises Busy."""
        try:
            async with self.reader.acquire(timeout=self.READ_WAIT) as c:
                return await c.fetch(query, *args)
        except (TimeoutError, asyncpg.QueryCanceledError) as e:
            raise Busy(str(e) or type(e).__name__) from e

    async def migrate(self) -> None:
        async with self._pool.acquire() as c:
            current = await c.fetchval(
                """SELECT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'candles_1m'
                     AND column_name = 'lockup')""")
            await c.execute(SCHEMA.read_text())
            span = None if current else await c.fetchrow("SELECT min(ts), max(ts) FROM ticks")
        if span is not None and span[0] is not None:
            # The schema (re)made the candle views empty: their policies only
            # look back a little, so materialize everything stored now.
            log.info("candle views remade (units, lockup): refreshing %s .. %s", *span)
            t = time.monotonic()
            await self.refresh_candles(int(span[0].timestamp()), int(span[1].timestamp()))
            log.info("candle views refreshed in %.0f s", time.monotonic() - t)

    # -- writes -----------------------------------------------------------

    async def write(self, blocks: Sequence[BlockData], pools: Iterable[Pool] = (),
                    assets: Iterable[Asset] = (), cursor: str | None = None,
                    target: int | None = None) -> None:
        """Rounds, the pools they moved (their state after the last of
        them), new asset metadata and the writer's cursor, all or nothing."""
        swaps = [(s, usd, b.algo_usd) for b in blocks for s, usd in zip(b.swaps, b.usd)]
        first_seen: dict[str, int] = {}
        for s, _, _ in swaps:
            first_seen.setdefault(s.pool, s.round)
        # Rows locked in one order, so the follower and a backfill writing
        # at once can't deadlock on pools or assets.
        pools = sorted((p for p in pools if p.address in first_seen), key=lambda p: p.address)
        assets = sorted(assets, key=lambda a: a.id)
        async with self._pool.acquire() as c:
            async with c.transaction():
                if blocks:
                    await c.execute(
                        """INSERT INTO blocks (round, ts, txns, tc, swaps)
                           SELECT * FROM unnest($1::bigint[], $2::timestamptz[], $3::int[],
                                                $4::bigint[], $5::int[])
                           ON CONFLICT (round) DO NOTHING""",
                        [b.round for b in blocks], [_dt(b.ts) for b in blocks],
                        [b.txns for b in blocks], [b.tc for b in blocks],
                        [len(b.swaps) for b in blocks])
                if swaps:
                    await c.execute(
                        """INSERT INTO swaps (ts, round, txn_offset, grp, top_index, protocol_id,
                               pool, app_id, trader, executor, via_app, asset_in, amount_in,
                               asset_out, amount_out, reserve_in, reserve_out, fee, usd, algo_usd)
                           SELECT * FROM unnest($1::timestamptz[], $2::bigint[], $3::bigint[],
                               $4::text[], $5::int[], $6::smallint[], $7::text[], $8::bigint[],
                               $9::text[], $10::text[], $11::bigint[], $12::bigint[],
                               $13::numeric[], $14::bigint[], $15::numeric[], $16::numeric[],
                               $17::numeric[], $18::numeric[], $19::float8[], $20::float8[])
                           ON CONFLICT (txn_offset, ts) DO NOTHING""",
                        [_dt(s.timestamp) for s, _, _ in swaps],
                        [s.round for s, _, _ in swaps],
                        [s.offset for s, _, _ in swaps],
                        [s.group or None for s, _, _ in swaps],
                        [s.top_index for s, _, _ in swaps],
                        [s.protocol_id for s, _, _ in swaps],
                        [s.pool for s, _, _ in swaps],
                        [s.app_id for s, _, _ in swaps],
                        [s.trader for s, _, _ in swaps],
                        [s.executor for s, _, _ in swaps],
                        [s.via_app for s, _, _ in swaps],
                        [s.asset_in for s, _, _ in swaps],
                        [_num(s.amount_in) for s, _, _ in swaps],
                        [s.asset_out for s, _, _ in swaps],
                        [_num(s.amount_out) for s, _, _ in swaps],
                        [_num(s.reserves.get(s.asset_in)) for s, _, _ in swaps],
                        [_num(s.reserves.get(s.asset_out)) for s, _, _ in swaps],
                        [_num(s.fee) for s, _, _ in swaps],
                        [usd for _, usd, _ in swaps],
                        [au for _, _, au in swaps])
                if pools:
                    # A backfill writes older rounds than the follower: the
                    # reserves only ever move forward in rounds.
                    await c.execute(
                        """INSERT INTO pools AS p (address, protocol_id, app_id, asset_1, asset_2,
                               reserve_1, reserve_2, round, first_round)
                           SELECT * FROM unnest($1::text[], $2::smallint[], $3::bigint[],
                               $4::bigint[], $5::bigint[], $6::numeric[], $7::numeric[],
                               $8::bigint[], $9::bigint[])
                           ON CONFLICT (address) DO UPDATE SET
                               protocol_id = CASE WHEN EXCLUDED.round >= p.round
                                   THEN EXCLUDED.protocol_id ELSE p.protocol_id END,
                               app_id = CASE WHEN EXCLUDED.round >= p.round
                                   THEN EXCLUDED.app_id ELSE p.app_id END,
                               reserve_1 = CASE WHEN EXCLUDED.round >= p.round
                                   THEN EXCLUDED.reserve_1 ELSE p.reserve_1 END,
                               reserve_2 = CASE WHEN EXCLUDED.round >= p.round
                                   THEN EXCLUDED.reserve_2 ELSE p.reserve_2 END,
                               round = GREATEST(p.round, EXCLUDED.round),
                               first_round = LEAST(p.first_round, EXCLUDED.first_round)""",
                        [p.address for p in pools], [p.protocol_id for p in pools],
                        [p.app_id for p in pools], [p.asset_a for p in pools],
                        [p.asset_b for p in pools], [_num(p.reserve_a) for p in pools],
                        [_num(p.reserve_b) for p in pools], [p.round for p in pools],
                        [first_seen[p.address] for p in pools])
                await self._insert_ticks(c, [(b.round, b.ts, t) for b in blocks for t in b.ticks])
                if assets:
                    await c.executemany(
                        """INSERT INTO assets (id, ticker, name, decimals, total, url, creator,
                               listed, logo)
                           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                           ON CONFLICT (id) DO UPDATE SET ticker = EXCLUDED.ticker,
                               name = EXCLUDED.name, decimals = EXCLUDED.decimals,
                               total = EXCLUDED.total, url = EXCLUDED.url,
                               creator = EXCLUDED.creator, listed = EXCLUDED.listed,
                               logo = EXCLUDED.logo, updated = now()""",
                        [(a.id, a.ticker, a.name, a.decimals, _num(a.total), a.url,
                          a.creator, a.listed, a.logo) for a in assets])
                if cursor is not None and blocks:
                    await self._set_cursor(c, cursor, max(b.round for b in blocks), target)

    async def write_ticks(self, rows: Sequence[tuple[int, int, Tick]]) -> None:
        """Ticks (round, block ts, tick) on their own: `adx ticks`."""
        async with self._pool.acquire() as c:
            async with c.transaction():
                await self._insert_ticks(c, rows)

    @staticmethod
    async def _insert_ticks(c, rows: Sequence[tuple[int, int, Tick]]) -> None:
        if not rows:
            return
        await c.execute(
            """INSERT INTO ticks (ts, round, asset, usd, algo, depth, swaps, vol, vol_algo,
                   buy, sell, units, lockup)
               SELECT * FROM unnest($1::timestamptz[], $2::bigint[], $3::bigint[],
                   $4::float8[], $5::float8[], $6::float8[], $7::int[], $8::float8[],
                   $9::float8[], $10::float8[], $11::float8[], $12::float8[], $13::float8[])
               ON CONFLICT (asset, round, ts) DO NOTHING""",
            [_dt(ts) for _, ts, _ in rows], [r for r, _, _ in rows],
            [t.asset for _, _, t in rows], [t.usd for _, _, t in rows],
            [t.algo for _, _, t in rows], [t.depth for _, _, t in rows],
            [t.swaps for _, _, t in rows], [t.vol for _, _, t in rows],
            [t.vol_algo for _, _, t in rows], [t.buy for _, _, t in rows],
            [t.sell for _, _, t in rows], [t.units for _, _, t in rows],
            [t.lockup for _, _, t in rows])

    async def fill_tick_extras(self, rows: Sequence[tuple[int, int, Tick]]) -> int:
        """Units and lockup onto stored ticks that lack them (`adx ticks
        --update`); every other column, and ticks not stored, stay as they
        are. Returns how many rows it filled."""
        if not rows:
            return 0
        status = await self._pool.execute(
            """UPDATE ticks t SET units = u.units, lockup = u.lockup
               FROM unnest($1::timestamptz[], $2::bigint[], $3::bigint[], $4::float8[],
                           $5::float8[]) AS u(ts, round, asset, units, lockup)
               WHERE t.asset = u.asset AND t.round = u.round AND t.ts = u.ts
                 AND (t.units IS NULL OR t.lockup IS NULL)""",
            [_dt(ts) for _, ts, _ in rows], [r for r, _, _ in rows],
            [t.asset for _, _, t in rows], [t.units for _, _, t in rows],
            [t.lockup for _, _, t in rows])
        return int(status.split()[-1])

    async def replace_ticks(self, first: int, last: int, ts_first: int, ts_last: int,
                            rows: Sequence[tuple[int, int, Tick]],
                            values: Sequence[tuple[Swap, float | None, float | None]]) -> int:
        """Rounds first..last (block times ts_first..ts_last) priced again
        (`adx ticks --heal`): their ticks replaced by `rows`, and each swap's
        (swap, usd, ALGO/USD) written where it changed, in one transaction.
        Returns how many swaps' values changed."""
        async with self._pool.acquire() as c:
            async with c.transaction():
                await c.execute(
                    """DELETE FROM ticks WHERE ts BETWEEN $1 AND $2
                         AND round BETWEEN $3 AND $4""",
                    _dt(ts_first), _dt(ts_last), first, last)
                await self._insert_ticks(c, rows)
                if not values:
                    return 0
                status = await c.execute(
                    """UPDATE swaps s SET usd = v.usd, algo_usd = v.algo_usd
                       FROM unnest($1::timestamptz[], $2::bigint[], $3::float8[], $4::float8[])
                           AS v(ts, txn_offset, usd, algo_usd)
                       WHERE s.ts = v.ts AND s.txn_offset = v.txn_offset
                         AND (s.usd IS DISTINCT FROM v.usd
                              OR s.algo_usd IS DISTINCT FROM v.algo_usd)""",
                    [_dt(s.timestamp) for s, _, _ in values], [s.offset for s, _, _ in values],
                    [u for _, u, _ in values], [a for _, _, a in values])
                return int(status.split()[-1])

    async def refresh_candles(self, ts_first: int, ts_last: int, now: float | None = None) -> None:
        """Materialize the candles over block times ts_first..ts_last after
        writing ticks there that the background refresh won't reach (it
        only looks a little way back). Finest first, since each interval is
        built on the one before; only buckets already over, so the newest
        stay real-time."""
        now_dt = datetime.fromtimestamp(time.time() if now is None else now, UTC)
        for secs, view in CANDLES.items():
            step = timedelta(seconds=secs)
            lo = _floor(_dt(ts_first), secs)
            hi = min(_floor(_dt(ts_last), secs) + step, _floor(now_dt, secs))
            if hi > lo:
                await self._pool.execute(
                    f"CALL refresh_continuous_aggregate('{view}', $1::timestamptz, $2::timestamptz)",
                    lo, hi)

    async def set_cursor(self, name: str, rnd: int, target: int | None = None) -> None:
        async with self._pool.acquire() as c:
            await self._set_cursor(c, name, rnd, target)

    @staticmethod
    async def _set_cursor(c, name: str, rnd: int, target: int | None) -> None:
        await c.execute(
            """INSERT INTO cursors (name, round, target, updated) VALUES ($1, $2, $3, now())
               ON CONFLICT (name) DO UPDATE SET round = EXCLUDED.round,
                   target = EXCLUDED.target, updated = now()""",
            name, rnd, target)

    async def save_usage(self, day: date, source: str, requests: int, nbytes: int) -> None:
        await self._pool.execute(
            """INSERT INTO source_usage (day, source, requests, bytes, updated)
               VALUES ($1, $2, $3, $4, now())
               ON CONFLICT (day, source) DO UPDATE SET
                   requests = GREATEST(source_usage.requests, EXCLUDED.requests),
                   bytes = GREATEST(source_usage.bytes, EXCLUDED.bytes), updated = now()""",
            day, source, requests, nbytes)

    # -- reads ------------------------------------------------------------

    async def usage(self, day: date) -> dict[str, tuple[int, int]]:
        """{source: (requests, bytes)} on a UTC day."""
        rows = await self._pool.fetch(
            "SELECT source, requests, bytes FROM source_usage WHERE day = $1", day)
        return {r["source"]: (r["requests"], r["bytes"]) for r in rows}

    async def cursor(self, name: str) -> Cursor | None:
        r = await self._pool.fetchrow(
            "SELECT round, target, updated FROM cursors WHERE name = $1", name)
        return None if r is None else Cursor(r["round"], r["target"], r["updated"])

    async def cursors(self) -> dict[str, Cursor]:
        rows = await self._pool.fetch("SELECT name, round, target, updated FROM cursors")
        return {r["name"]: Cursor(r["round"], r["target"], r["updated"]) for r in rows}

    async def load_assets(self) -> list[dict]:
        rows = await self._pool.fetch(
            "SELECT id, ticker, name, decimals, total, url, creator, listed, logo FROM assets")
        return [{**dict(r), "total": int(r["total"])} for r in rows]

    async def load_pools(self) -> list[Pool]:
        """Every stored pool as it stands, with the time of its last stored
        swap (`swap_ts`, 0 if none)."""
        rows = await self._pool.fetch(
            """SELECT p.address, p.protocol_id, p.app_id, p.asset_1, p.asset_2, p.reserve_1,
                      p.reserve_2, p.round, b.ts, s.ts AS swap_ts
               FROM pools p LEFT JOIN blocks b ON b.round = p.round
               LEFT JOIN LATERAL (
                   SELECT ts FROM swaps WHERE swaps.pool = p.address
                   ORDER BY ts DESC, txn_offset DESC LIMIT 1) s ON true""")
        return [Pool(r["address"], r["protocol_id"], r["app_id"], r["asset_1"], r["asset_2"],
                     int(r["reserve_1"]), int(r["reserve_2"]), r["round"],
                     _epoch(r["ts"]) or 0, _epoch(r["swap_ts"]) or 0) for r in rows]

    async def pools_first_state(self) -> dict[str, tuple[int, dict[int, int]]]:
        """Each pool's reserves just before its first stored swap (that
        swap's reserves after, less what it moved): {address: (its round,
        {asset: reserve})}. `adx ticks --update` starts every pool there."""
        rows = await self._pool.fetch(
            """SELECT DISTINCT ON (pool) pool, round, asset_in, amount_in, reserve_in,
                      asset_out, amount_out, reserve_out
               FROM swaps WHERE reserve_in IS NOT NULL AND reserve_out IS NOT NULL
               ORDER BY pool, ts, txn_offset""")
        return {r["pool"]: (r["round"], {
                    r["asset_in"]: max(0, int(r["reserve_in"]) - int(r["amount_in"])),
                    r["asset_out"]: int(r["reserve_out"]) + int(r["amount_out"])})
                for r in rows}

    async def pool_births(self, after: int) -> dict[str, int]:
        """Pools made after round `after`: {address: the round each was made
        in}. Asset and app ids come from the chain's txn counter, which each
        block stores as `tc` (the counter after it), so a pool's LP token
        with an id above the counter after `after` was made later, in the
        first block whose counter reaches it. No pool is older than its LP
        token. Rounds before the first stored block count as that block."""
        tc = await self._pool.fetchval(
            "SELECT tc FROM blocks WHERE round <= $1 ORDER BY round DESC LIMIT 1", after)
        if tc is None:
            tc = await self._pool.fetchval("SELECT tc FROM blocks ORDER BY round LIMIT 1")
        if tc is None:
            return {}
        pools = await self._pool.fetch(
            "SELECT address, token_id FROM pools WHERE token_id > $1", tc)
        if not pools:
            return {}
        blocks = await self._pool.fetch(
            "SELECT round, tc FROM blocks WHERE tc > $1 ORDER BY round", tc)
        rounds, tcs = [b["round"] for b in blocks], [b["tc"] for b in blocks]
        out = {}
        for p in pools:
            i = bisect_left(tcs, p["token_id"])
            if i < len(rounds):
                out[p["address"]] = rounds[i]
        return out

    async def pool_corrections(self) -> list[tuple[int, Pool]]:
        """Pools whose stored state is newer than their last stored swap:
        reserves adx.market.enrich read from the pool itself (a deposit or a
        withdrawal moved them, which no swap shows). [(its round, pool)],
        oldest first. Only the latest read of each is kept, so a pool read
        and then swapped again isn't here."""
        rows = await self._pool.fetch(
            """SELECT p.address, p.protocol_id, p.app_id, p.asset_1, p.asset_2, p.reserve_1,
                      p.reserve_2, p.round
               FROM pools p CROSS JOIN LATERAL (
                   SELECT round FROM swaps WHERE swaps.pool = p.address
                   ORDER BY ts DESC, txn_offset DESC LIMIT 1) s
               WHERE p.round > s.round ORDER BY p.round, p.address""")
        return [(r["round"], Pool(r["address"], r["protocol_id"], r["app_id"], r["asset_1"],
                                  r["asset_2"], int(r["reserve_1"]), int(r["reserve_2"]),
                                  r["round"])) for r in rows]

    async def pools_before(self, addresses: Sequence[str], rnd: int, ts: int | None = None
                           ) -> dict[str, tuple[int, dict[int, int], int]]:
        """Each pool's reserves after its last stored swap before `rnd`:
        {address: (round, {asset: reserve}, that swap's time)}. `ts`, the
        timestamp of `rnd`, only narrows the chunks searched."""
        if not addresses:
            return {}
        rows = await self._pool.fetch(
            """SELECT p.address, s.round, s.ts, s.asset_in, s.reserve_in, s.asset_out,
                      s.reserve_out
               FROM unnest($1::text[]) AS p(address)
               CROSS JOIN LATERAL (
                   SELECT round, ts, asset_in, reserve_in, asset_out, reserve_out FROM swaps
                   WHERE swaps.pool = p.address AND swaps.round < $2
                     AND swaps.ts <= $3 AND reserve_in IS NOT NULL AND reserve_out IS NOT NULL
                   ORDER BY ts DESC, txn_offset DESC LIMIT 1) s""",
            list(addresses), rnd, _dt(ts) if ts is not None else datetime.max.replace(tzinfo=UTC))
        return {r["address"]: (r["round"], {r["asset_in"]: int(r["reserve_in"]),
                                            r["asset_out"]: int(r["reserve_out"])},
                               _epoch(r["ts"]))
                for r in rows}

    async def asset_swaps(self, asset: int, limit: int) -> list[dict]:
        """An asset's latest stored swaps, bought or sold, newest first: one
        row per pool swap (a route's hops are separate rows), raw amounts."""
        cols = ("ts, round, txn_offset, grp, protocol_id, pool, trader, via_app, "
                "asset_in, amount_in, asset_out, amount_out, usd")
        rows = await self.read(
            f"""SELECT * FROM (
                  (SELECT {cols} FROM swaps WHERE asset_in = $1 ORDER BY ts DESC, txn_offset DESC LIMIT $2)
                  UNION ALL
                  (SELECT {cols} FROM swaps WHERE asset_out = $1 ORDER BY ts DESC, txn_offset DESC LIMIT $2)
                ) s ORDER BY ts DESC, txn_offset DESC LIMIT $2""",
            asset, limit)
        return [dict(r) for r in rows]

    async def block_ts(self, rnd: int) -> int | None:
        ts = await self._pool.fetchval("SELECT ts FROM blocks WHERE round = $1", rnd)
        return None if ts is None else int(ts.timestamp())

    async def block_span(self, first: int, last: int) -> tuple[int, int] | None:
        """(first, last) block times of the rounds stored in first..last.
        A block's time never goes below the one before it, so these are the
        times of the first and last stored rounds, found on the round key:
        min(ts)/max(ts) walked the ts index from the oldest block instead
        (6 s a call once months of history were stored)."""
        r = await self._pool.fetchrow(
            """SELECT (SELECT ts FROM blocks WHERE round BETWEEN $1 AND $2
                       ORDER BY round LIMIT 1),
                      (SELECT ts FROM blocks WHERE round BETWEEN $1 AND $2
                       ORDER BY round DESC LIMIT 1)""", first, last)
        if r[0] is None:
            return None
        return int(r[0].timestamp()), int(r[1].timestamp())

    async def first_tick_round(self) -> int | None:
        return await self._pool.fetchval("SELECT min(round) FROM ticks")

    async def blocks_since(self, ts: int, last: int) -> list[BlockRow]:
        """Stored blocks from `ts` (block time) up to round `last`, in order."""
        rows = await self._pool.fetch(
            """SELECT round, ts, txns, swaps FROM blocks
               WHERE ts >= $1 AND round <= $2 ORDER BY round""", _dt(ts), last)
        return [BlockRow(r["round"], int(r["ts"].timestamp()), r["txns"], r["swaps"])
                for r in rows]

    async def swaps_between(self, first: int, last: int, ts_first: int,
                            ts_last: int) -> list[Swap]:
        """Stored swaps of rounds first..last (whose block times are
        ts_first..ts_last), in execution order."""
        rows = await self._pool.fetch(
            """SELECT * FROM swaps WHERE ts BETWEEN $1 AND $2 AND round BETWEEN $3 AND $4
               ORDER BY txn_offset""", _dt(ts_first), _dt(ts_last), first, last)
        return [_swap(r) for r in rows]

    async def swap_usd_between(self, first: int, last: int, ts_first: int,
                               ts_last: int) -> dict[int, float | None]:
        """Stored swaps of rounds first..last: {txn offset: USD value}."""
        rows = await self._pool.fetch(
            """SELECT txn_offset, usd FROM swaps
               WHERE ts BETWEEN $1 AND $2 AND round BETWEEN $3 AND $4""",
            _dt(ts_first), _dt(ts_last), first, last)
        return {r["txn_offset"]: r["usd"] for r in rows}

    async def ticks_between(self, first: int, last: int, ts_first: int,
                            ts_last: int) -> list[tuple[int, int, float]]:
        """Stored ticks of rounds first..last as (round, asset, USD price)."""
        rows = await self._pool.fetch(
            """SELECT round, asset, usd FROM ticks
               WHERE ts BETWEEN $1 AND $2 AND round BETWEEN $3 AND $4""",
            _dt(ts_first), _dt(ts_last), first, last)
        return [(r["round"], r["asset"], r["usd"]) for r in rows]

    async def _with_prior(self, view: str, cols: str, asset: int, interval: int,
                          start: int, end: int) -> list:
        """An asset's rows of a candle view in [start, end) and the last one
        before `start`, oldest first. The views can't stop at the newest
        row: "the last before" reads and sorts every earlier one, months of
        them for a busy asset. So it's looked for close by first, and in
        the whole history only for an asset that was quiet there."""
        near = start - max(86400, PRIOR_CANDLES * interval)
        rows = await self.read(
            f"""(SELECT {cols} FROM {view} WHERE asset = $1 AND bucket >= $4 AND bucket < $2
                 ORDER BY bucket DESC LIMIT 1)
                UNION ALL
                (SELECT {cols} FROM {view} WHERE asset = $1 AND bucket >= $2 AND bucket < $3
                 ORDER BY bucket)""",
            asset, _dt(start), _dt(end), _dt(max(0, near)))
        rows = sorted(rows, key=lambda r: r["bucket"])
        if near > 0 and (not rows or rows[0]["bucket"] >= _dt(start)):
            rows = [*await self.read(
                f"""SELECT {cols} FROM {view} WHERE asset = $1 AND bucket < $2
                    ORDER BY bucket DESC LIMIT 1""", asset, _dt(near)), *rows]
        return rows

    async def candles_behind(self) -> int | None:
        """Seconds of ticks the minute candles aren't stored for yet, or
        None if there are none. The database's own job keeps this to a few
        minutes; past an hour it isn't running, and every chart is summed
        from raw ticks as it's asked for."""
        rows = await self.read(
            """SELECT extract(epoch FROM (SELECT max(ts) FROM ticks)
                      - _timescaledb_functions.to_timestamp(
                          _timescaledb_functions.cagg_watermark(mat_hypertable_id))) AS s
               FROM _timescaledb_catalog.continuous_agg WHERE user_view_name = 'candles_1m'""")
        s = rows[0]["s"] if rows else None
        return None if s is None else max(0, int(s))

    async def candles(self, asset: int, interval: int, start: int, end: int,
                      in_algo: bool = False) -> list[dict]:
        """An asset's candles from `start` up to `end` (epoch seconds), oldest
        first: {t, o, h, l, c, v, n} with prices and volume in USD, or in
        ALGO. Each candle opens at the close of the one before it (the
        price before its first block), so its high and low include that."""
        view = CANDLES[interval]
        sfx = "_algo" if in_algo else ""
        cols = (f"bucket, open{sfx} AS o, high{sfx} AS h, low{sfx} AS l, close{sfx} AS c, "
                f"vol{sfx} AS v, swaps AS n")
        rows = await self._with_prior(view, cols, asset, interval, start, end)
        out, prev = [], None
        for r in rows:
            t = int(r["bucket"].timestamp())
            o = prev if prev is not None else r["o"]
            prev = r["c"]
            if t < start:
                continue
            out.append({"t": t, "o": o, "h": max(r["h"], o), "l": min(r["l"], o), "c": r["c"],
                        "v": r["v"], "n": int(r["n"])})
        return out

    # -- the compatible API's reads (adx.api.compat), all on the readers ----

    async def candle_rows(self, asset: int, interval: int, start: int, end: int) -> list[dict]:
        """An asset's stored candles of one interval in [start, end), and
        the last one before `start` (the price going in), oldest first,
        with every column; `t` is the bucket's start (epoch seconds)."""
        view = CANDLES[interval]
        cols = ("bucket, open, high, low, close, open_algo, high_algo, low_algo, close_algo, "
                "depth, swaps, vol, vol_algo, units, lockup")
        rows = await self._with_prior(view, cols, asset, interval, start, end)
        return [{**dict(r), "t": int(r["bucket"].timestamp()), "swaps": int(r["swaps"])}
                for r in rows]

    async def window_stats(self, now: int) -> dict[int, dict]:
        """Per asset that traded in the last week: swaps and volume (USD,
        ALGO) over the last hour, day and week (whole buckets: 5 minutes
        for the hour and the day, an hour for the week), what was bought and
        sold of it (USD) over the day and the week, and its closes (USD,
        ALGO) an hour, a day and a week before `now`: the close of the last
        bucket that ended by then, looking back as far again."""
        hour, day, week = 3600, 86400, 7 * 86400
        out: dict[int, dict] = {}

        def row(a: int) -> dict:
            r = out.get(a)
            if r is None:
                r = out[a] = {"n1h": 0, "v1h": 0.0, "va1h": 0.0, "n1d": 0, "v1d": 0.0,
                              "va1d": 0.0, "b1d": 0.0, "s1d": 0.0, "n7d": 0, "v7d": 0.0,
                              "va7d": 0.0, "b7d": 0.0, "s7d": 0.0}
            return r

        def put(r, keys) -> None:
            # Sums of sums come back as numeric (swaps) or NULL (no rows in a filter).
            row(r["asset"]).update({k: (int if k[0] == "n" else float)(r[k] or 0) for k in keys})

        for r in await self.read(
                """SELECT asset,
                       sum(swaps) FILTER (WHERE bucket >= $2) AS n1h,
                       sum(vol) FILTER (WHERE bucket >= $2) AS v1h,
                       sum(vol_algo) FILTER (WHERE bucket >= $2) AS va1h,
                       sum(swaps) AS n1d, sum(vol) AS v1d, sum(vol_algo) AS va1d,
                       sum(buy) AS b1d, sum(sell) AS s1d
                   FROM candles_5m WHERE bucket >= $1 GROUP BY asset""",
                _dt(now - day), _dt(now - hour)):
            put(r, ("n1h", "v1h", "va1h", "n1d", "v1d", "va1d", "b1d", "s1d"))
        for r in await self.read(
                """SELECT asset, sum(swaps) AS n7d, sum(vol) AS v7d, sum(vol_algo) AS va7d,
                          sum(buy) AS b7d, sum(sell) AS s7d
                   FROM candles_1h WHERE bucket >= $1 GROUP BY asset""", _dt(now - week)):
            put(r, ("n7d", "v7d", "va7d", "b7d", "s7d"))
        for key, view, step, ago in (("1h", "candles_5m", 300, hour),
                                     ("1d", "candles_1h", hour, day),
                                     ("7d", "candles_1h", hour, week)):
            for r in await self.read(
                    f"""SELECT DISTINCT ON (asset) asset, close, close_algo FROM {view}
                        WHERE bucket <= $1 AND bucket > $2 ORDER BY asset, bucket DESC""",
                    _dt(now - ago - step), _dt(now - 2 * ago - step)):
                row(r["asset"])[f"p{key}"] = (r["close"], r["close_algo"])
        return out

    async def sparks(self, start: int, step: int) -> dict[int, list[tuple[int, float]]]:
        """Per asset that traded since `start`: [(bucket start, USD close at
        its end)] for each `step`-second bucket it traded in (hourly
        candles, buckets aligned to the epoch), oldest first."""
        out: dict[int, list[tuple[int, float]]] = {}
        for r in await self.read(
                """SELECT asset, time_bucket($2::interval, bucket) AS b, last(close, bucket) AS c
                   FROM candles_1h WHERE bucket >= $1 GROUP BY asset, b ORDER BY asset, b""",
                _dt(start), timedelta(seconds=step)):
            if r["c"] is not None:
                out.setdefault(r["asset"], []).append((int(r["b"].timestamp()), float(r["c"])))
        return out

    async def asset_extras(self, ids: Sequence[int] | None = None) -> dict[int, dict]:
        """What the compatible API serves beyond the page's metadata (see
        adx.market.enrich): role addresses, creation, supply, url, and what
        the reserve holds (None until read)."""
        q = """SELECT id, total, url, creator, role_manager AS manager, role_reserve AS reserve,
                      role_freeze AS freeze, role_clawback AS clawback, roles_read,
                      created_round, created_ts, updated, reserve_amount FROM assets"""
        rows = await (self.read(q + " WHERE id = ANY($1::bigint[])", list(ids))
                      if ids is not None else self.read(q))
        return {r["id"]: {**dict(r), "total": int(r["total"]),
                          "reserve_amount": (None if r["reserve_amount"] is None
                                             else int(r["reserve_amount"])),
                          "created_ts": _epoch(r["created_ts"]), "updated": _epoch(r["updated"])}
                for r in rows}

    async def pool_extras(self) -> dict[str, dict]:
        """Every stored pool's LP token, supply, fee and creation (see
        adx.market.enrich; None until read), and the time of its first
        stored swap."""
        rows = await self.read(
            """SELECT p.address, p.token_id, p.token_supply, p.fee_ppm, p.created_ts,
                      b.ts AS first_ts
               FROM pools p LEFT JOIN blocks b ON b.round = p.first_round""")
        return {r["address"]: {
                    "token_id": r["token_id"],
                    "token_supply": (None if r["token_supply"] is None
                                     else int(r["token_supply"])),
                    "fee_ppm": r["fee_ppm"], "created_ts": _epoch(r["created_ts"]),
                    "first_ts": _epoch(r["first_ts"])}
                for r in rows}

    async def swaps_page(self, *, asset: int | None = None, address: str | None = None,
                         executor: str | None = None, start: int | None = None,
                         end: int | None = None, after: int | None = None, limit: int = 50,
                         by_value: bool = False, desc: bool = True,
                         denom: int | None = None) -> list[dict]:
        """Stored pool swaps, newest (or oldest, or biggest) first, keyset
        paged: `after` is the offset of the last swap of the page before.
        Each row also carries `denom_usd`, the USD price of asset `denom`
        at the swap (the last tick at or before its round), if asked."""
        args: list = []

        def arg(v) -> str:
            args.append(v)
            return f"${len(args)}"

        conds = []
        if start:
            conds.append(f"ts >= {arg(_dt(start))}")
        if end is not None:
            conds.append(f"ts < {arg(_dt(end))}")
        if address is not None:
            conds.append(f"trader = {arg(address)}")
        if executor is not None:
            conds.append(f"executor = {arg(executor)}")
        if by_value:
            conds.append("usd IS NOT NULL")
        cmp = "<" if desc else ">"
        if after is not None:
            mark = await self.read(
                "SELECT ts, usd FROM swaps WHERE txn_offset = $1 LIMIT 1", after)
            if by_value:
                if not mark or mark[0]["usd"] is None:
                    return []
                conds.append(f"(usd, txn_offset) {cmp} ({arg(mark[0]['usd'])}, {arg(after)})")
            elif mark:
                conds.append(f"(ts, txn_offset) {cmp} ({arg(mark[0]['ts'])}, {arg(after)})")
            else:
                conds.append(f"txn_offset {cmp} {arg(after)}")
        way = "DESC" if desc else "ASC"
        # NULLS as in the index swaps_usd (none are left after the filter).
        nulls = "NULLS LAST" if desc else "NULLS FIRST"
        order = (f"usd {way} {nulls}, txn_offset {way}" if by_value
                 else f"ts {way}, txn_offset {way}")
        cols = ("ts, round, txn_offset, grp, protocol_id, trader, executor, asset_in, "
                "amount_in, asset_out, amount_out, usd, algo_usd")
        lim = arg(limit)
        where = " AND ".join(conds) or "TRUE"
        if asset is not None:
            a = arg(asset)
            inner = (f"(SELECT {cols} FROM swaps WHERE asset_in = {a} AND {where} "
                     f"ORDER BY {order} LIMIT {lim}) UNION ALL "
                     f"(SELECT {cols} FROM swaps WHERE asset_out = {a} AND {where} "
                     f"ORDER BY {order} LIMIT {lim})")
        else:
            inner = f"SELECT {cols} FROM swaps WHERE {where}"
        denom_col = "NULL::float8"
        if denom is not None:
            d = arg(denom)
            denom_col = (f"(SELECT t.usd FROM ticks t WHERE t.asset = {d} AND t.round <= s.round"
                         f" AND t.ts <= s.ts AND t.ts > s.ts - interval '7 days'"
                         f" ORDER BY t.round DESC LIMIT 1)")
        rows = await self.read(
            f"""SELECT s.*, {denom_col} AS denom_usd
                FROM (SELECT * FROM ({inner}) u ORDER BY {order} LIMIT {lim}) s
                ORDER BY {order}""", *args)
        return [dict(r) for r in rows]

    async def assets_needing_info(self, limit: int, skip: Sequence[int] = ()
                                  ) -> list[tuple[int, bool, int | None]]:
        """Stored assets whose roles weren't read yet, or whose creation
        round has no time yet: [(id, roles_read, created_round)], those
        traded most recently first; none in `skip`."""
        rows = await self._pool.fetch(
            """SELECT a.id, a.roles_read, a.created_round FROM assets a
               WHERE (NOT a.roles_read OR (a.created_round IS NOT NULL AND a.created_ts IS NULL))
                 AND a.id <> ALL($2::bigint[])
               ORDER BY (SELECT max(p.round) FROM pools p
                         WHERE p.asset_1 = a.id OR p.asset_2 = a.id) DESC NULLS LAST, a.id DESC
               LIMIT $1""", limit, list(skip))
        return [(r["id"], r["roles_read"], r["created_round"]) for r in rows]

    async def set_asset_info(self, asset: int, roles: dict[str, str | None] | None,
                             created_round: int | None, created_ts: int | None) -> None:
        """What adx.market.enrich read about an asset. `roles` None: not read."""
        if roles is not None:
            await self._pool.execute(
                """UPDATE assets SET role_manager = $2, role_reserve = $3, role_freeze = $4,
                       role_clawback = $5, roles_read = true WHERE id = $1""",
                asset, roles.get("manager"), roles.get("reserve"), roles.get("freeze"),
                roles.get("clawback"))
        if created_round is not None:
            await self._pool.execute(
                "UPDATE assets SET created_round = $2, created_ts = $3 WHERE id = $1",
                asset, created_round, _dt(created_ts) if created_ts is not None else None)

    async def assets_needing_reserve(self, limit: int, stale_after: int, now: int,
                                     skip: Sequence[int] = ()) -> list[tuple[int, str]]:
        """[(asset, its reserve address)]: assets in a stored pool whose
        reserve is set and whose holding was never read, or was read more
        than `stale_after` seconds ago (oldest first); none in `skip`."""
        rows = await self._pool.fetch(
            """SELECT a.id, a.role_reserve FROM assets a
               WHERE a.roles_read AND a.role_reserve IS NOT NULL
                 AND (a.reserve_ts IS NULL OR a.reserve_ts < $2)
                 AND a.id <> ALL($3::bigint[])
                 AND EXISTS (SELECT 1 FROM pools p WHERE p.asset_1 = a.id OR p.asset_2 = a.id)
               ORDER BY a.reserve_ts NULLS FIRST, a.id
               LIMIT $1""", limit, _dt(now - stale_after), list(skip))
        return [(r["id"], r["role_reserve"]) for r in rows]

    async def set_reserve_amount(self, asset: int, amount: int, now: int) -> None:
        """What an asset's reserve address held of it at `now`."""
        await self._pool.execute(
            "UPDATE assets SET reserve_amount = $2, reserve_ts = $3 WHERE id = $1",
            asset, _num(amount), _dt(now))

    async def pools_needing_info(self, limit: int, stale_after: int, now: int,
                                 skip: Sequence[str] = ()) -> list[tuple[Pool, int | None]]:
        """[(pool, its LP token id or None)]: pools whose LP token was never
        read, deepest first by their ALGO side, then those read more than
        `stale_after` seconds ago, oldest read first (deposits and
        withdrawals move a pool's LP supply and reserves, and we don't
        decode them: an idle pool drained a week ago would still look full);
        none in `skip`."""
        rows = await self._pool.fetch(
            """SELECT p.address, p.protocol_id, p.app_id, p.asset_1, p.asset_2, p.reserve_1,
                      p.reserve_2, p.round, p.token_id
               FROM pools p
               WHERE (p.token_id IS NULL OR p.info_ts < $2)
                 AND p.address <> ALL($3::text[])
               ORDER BY p.token_id IS NOT NULL,
                        CASE WHEN p.token_id IS NULL AND p.asset_2 = 0 THEN p.reserve_2 ELSE 0 END
                            DESC,
                        p.info_ts NULLS FIRST, p.round DESC
               LIMIT $1""", limit, _dt(now - stale_after), list(skip))
        return [(Pool(r["address"], r["protocol_id"], r["app_id"], r["asset_1"], r["asset_2"],
                      int(r["reserve_1"]), int(r["reserve_2"]), r["round"]), r["token_id"])
                for r in rows]

    async def set_pool_info(self, address: str, token_id: int, token_supply: int | None,
                            fee_ppm: int | None, created_ts: int | None, now: int) -> None:
        await self._pool.execute(
            """UPDATE pools SET token_id = $2, token_supply = $3, fee_ppm = $4,
                   created_ts = COALESCE($5, created_ts), info_ts = $6 WHERE address = $1""",
            address, token_id, _num(token_supply), fee_ppm,
            _dt(created_ts) if created_ts is not None else None, _dt(now))

    async def set_pool_reserves(self, address: str, reserve_1: int, reserve_2: int,
                                rnd: int) -> bool:
        """Reserves read from the pool's own state as of round `rnd` (see
        adx.market.enrich): stored only if no swap of a later round already
        was, like the follower's. Whether they were."""
        r = await self._pool.execute(
            """UPDATE pools SET reserve_1 = $2, reserve_2 = $3, round = $4
               WHERE address = $1 AND round < $4""",
            address, _num(reserve_1), _num(reserve_2), rnd)
        return r.endswith(" 1")

    async def bounds(self) -> Bounds | None:
        r = await self._pool.fetchrow("SELECT min(round), max(round), count(*) FROM blocks")
        return None if r[2] == 0 else Bounds(r[0], r[1], r[2])

    async def gaps(self, first: int | None = None,
                   last: int | None = None) -> list[tuple[int, int]]:
        """Runs of rounds missing between stored ones: [(from, to)]."""
        rows = await self._pool.fetch(
            """SELECT round + 1 AS lo, nxt - 1 AS hi FROM (
                   SELECT round, lead(round) OVER (ORDER BY round) AS nxt FROM blocks
                   WHERE round BETWEEN $1 AND $2) t
               WHERE nxt > round + 1 ORDER BY lo""",
            first if first is not None else 0, last if last is not None else 2**62)
        return [(r["lo"], r["hi"]) for r in rows]

    async def stats(self) -> dict:
        r = await self._pool.fetchrow(
            """SELECT (SELECT count(*) FROM swaps) AS swaps,
                      (SELECT count(*) FROM pools) AS pools,
                      (SELECT count(*) FROM assets) AS assets,
                      pg_database_size(current_database()) AS bytes""")
        return dict(r)


def _floor(d: datetime, secs: int) -> datetime:
    return _dt(int(d.timestamp()) // secs * secs)


def _epoch(d: datetime | None) -> int | None:
    return None if d is None else int(d.timestamp())


def _swap(r) -> Swap:
    reserves = {}
    if r["reserve_in"] is not None:
        reserves[r["asset_in"]] = int(r["reserve_in"])
    if r["reserve_out"] is not None:
        reserves[r["asset_out"]] = int(r["reserve_out"])
    return Swap(
        round=r["round"], timestamp=int(r["ts"].timestamp()), offset=r["txn_offset"],
        group=r["grp"] or "", top_index=r["top_index"], protocol_id=r["protocol_id"],
        pool=r["pool"], app_id=r["app_id"], trader=r["trader"], executor=r["executor"],
        via_app=r["via_app"], asset_in=r["asset_in"], amount_in=int(r["amount_in"]),
        asset_out=r["asset_out"], amount_out=int(r["amount_out"]), reserves=reserves,
        fee=int(r["fee"]),
    )
