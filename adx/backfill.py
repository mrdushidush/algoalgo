"""Store past rounds: a range, oldest first, or the gaps in what is stored.

A job's progress is the 'backfill' cursor (last stored round, target), so
`adx backfill` with no range resumes it. Rounds are written in batches, one
transaction each with the cursor. Pools start from their stored state
before the range, if any, and prices warm up as the range's own swaps come
in: the first minutes of a range into the unknown past may have no USD
values (the raw amounts and reserves are always stored).

Nodely limits requests per IP, and the live follower uses that quota too:
run long backfills from another machine (e.g. through an ssh tunnel to the
database) rather than from the server's own IP.
"""

import asyncio
import logging
import time

from adx.chain.algod import Algod, BudgetExhausted
from adx.db.store import BACKFILL, Store
from adx.market.assets import AssetBook
from adx.market.pact_v2 import PactV2Apps
from adx.market.pools import PactApps, Pool, PoolBook, StammApps
from adx.market.live import swap_usd
from adx.market.prices import Prices
from adx.market.ticks import block_ticks
from adx.pipeline import BlockData, Processor

log = logging.getLogger(__name__)

ROUNDS_PER_DAY = 30_857  # at ~2.8 s a round


class Backfill:
    def __init__(self, algod: Algod, store: Store, concurrency: int = 6,
                 batch_seconds: float = 2.0):
        self.algod = algod
        self.store = store
        self.assets = AssetBook(algod, None)
        self.pools = PoolBook()
        self.pact = PactApps(algod)
        self.stamm = StammApps(algod)
        # Rounds stored in order, each once: holdings read as they're needed.
        self.pact_v2 = PactV2Apps(algod, background=False)
        self.prices = Prices(self.pools, self._decimals, self.assets.decimals_known)
        self.proc = Processor(self.assets, self.pools, self.pact, self.prices, stamm=self.stamm,
                              pact_v2=self.pact_v2)
        self._concurrency = concurrency
        self._batch_seconds = batch_seconds
        self._ready = False

    def _decimals(self, asset_id: int) -> int:
        a = self.assets.get(asset_id)
        return a.decimals if a is not None else 0

    async def _prepare(self) -> None:
        if not self._ready:
            await self.assets.load_public_list()
            self.assets.load_rows(await self.store.load_assets())
            self._ready = True

    async def _seed_pools(self, start: int, ts: int | None = None) -> None:
        """The pool book as it stood before `start`, from stored swaps.
        `ts`, the block time of `start` if known, starts each pool's search
        there instead of at its newest swap (far quicker far back)."""
        self.pools.pools.clear()
        self.pools.by_asset.clear()
        stored = await self.store.load_pools()
        before = await self.store.pools_before([p.address for p in stored], start, ts)
        for p in stored:
            prior = before.get(p.address)
            if prior is None:
                continue
            rnd, res, ts = prior
            self.pools.add(Pool(p.address, p.protocol_id, p.app_id, p.asset_a, p.asset_b,
                                res.get(p.asset_a, 0), res.get(p.asset_b, 0), rnd, ts, ts))
        self.prices.refresh()

    async def run(self, start: int, end: int, cursor: str | None = BACKFILL) -> None:
        """Store rounds start..end. With a cursor name, progress is saved
        under it (with `end` as the target) in every batch."""
        await self._prepare()
        await self._seed_pools(start)
        total = end - start + 1
        log.info("backfill %d..%d (%d rounds), %d pools known before it",
                 start, end, total, len(self.pools.pools))
        rnd = start
        batch: list[BlockData] = []
        touched: set[str] = set()
        span: list[int] = []      # block times written: candles to refresh at the end
        t0 = last_write = last_log = time.monotonic()
        u = self.algod.usage
        requests, nbytes = (await self.store.usage(u.day)).get(BACKFILL, (0, 0))
        u.seed(u.day, requests, nbytes)
        errors = 0
        while rnd <= end or batch:
            try:
                if rnd <= end:
                    hi = min(end, rnd + self._concurrency * 4 - 1)
                    sem = asyncio.Semaphore(self._concurrency)

                    async def fetch(r: int) -> bytes | None:
                        async with sem:
                            return await self.algod.block(r)

                    tasks = [asyncio.create_task(fetch(r)) for r in range(rnd, hi + 1)]
                    try:
                        for r, task in zip(range(rnd, hi + 1), tasks):
                            raw = await task
                            if raw is None:
                                raise RuntimeError(f"round {r} is not available at the node")
                            data = await self.proc.process(r, raw)
                            batch.append(data)
                            touched |= data.pools
                            rnd = r + 1
                    finally:
                        for t in tasks:
                            t.cancel()
                now = time.monotonic()
                if batch and (rnd > end or now - last_write >= self._batch_seconds):
                    new_assets = self.assets.unsaved()
                    await self.store.write(batch, [self.pools.pools[a] for a in touched],
                                           new_assets, cursor=cursor, target=end)
                    self.assets.mark_saved(new_assets)
                    span = [min(span[:1] + [batch[0].ts]), batch[-1].ts]
                    batch, touched, last_write = [], set(), now
                if now - last_log >= 30 or rnd > end:
                    await self.store.save_usage(u.day, BACKFILL, u.requests, u.bytes)
                    done = rnd - start
                    rate = done / max(now - t0, 1e-9)
                    eta = (end - rnd + 1) / rate if rate else float("inf")
                    log.info("backfill at round %d: %d/%d (%.1f%%), %.1f rounds/s, ETA %s",
                             rnd - 1, done, total, 100 * done / total, rate, _hms(eta))
                    last_log = now
                errors = 0
            except asyncio.CancelledError:
                raise
            except BudgetExhausted as e:
                log.warning("backfill paused until %s UTC: %s (today: %d requests, %.2f GB)",
                            time.strftime("%H:%M:%S", time.gmtime(e.until)), e.reason,
                            u.requests, u.bytes / 1e9)
                await self.store.save_usage(u.day, BACKFILL, u.requests, u.bytes)
                await asyncio.sleep(max(1.0, e.until - time.time()) + 5)
            except Exception:
                errors += 1
                delay = min(3 * 2 ** (errors - 1), 300)
                log.exception("backfill error at round %d; retrying in %d s", rnd, delay)
                await asyncio.sleep(delay)
        if span:
            await self.store.refresh_candles(*span)
        log.info("backfill %d..%d done in %s", start, end, _hms(time.monotonic() - t0))

    async def resume(self) -> bool:
        """Continue the saved job; False if there is none left to do."""
        cur = await self.store.cursor(BACKFILL)
        if cur is None or cur.target is None or cur.round >= cur.target:
            return False
        await self.run(cur.round + 1, cur.target)
        return True

    async def start(self, first: int, last: int) -> None:
        """A new job (it replaces any saved one)."""
        await self.store.set_cursor(BACKFILL, first - 1, last)
        await self.run(first, last)

    async def fill_gaps(self) -> int:
        gaps = await self.store.gaps()
        for lo, hi in gaps:
            await self.run(lo, hi, cursor=None)
        return len(gaps)


async def derive_ticks(store: Store, first: int, last: int, chunk: int = 2000,
                       fill: bool = False, heal: bool = False) -> int:
    """Ticks for stored rounds first..last from the database alone, as the
    follower writes them: the pools as they stood before `first`, then the
    stored swaps replayed round by round. Then the candles over the range
    are refreshed. Idempotent (ticks already stored stay as they are);
    returns how many it computed.

    `fill`: instead, put units and lockup on the stored ticks that lack
    them (rows from before 12-10), writing nothing else. Every stored pool
    counts toward lockup from the start, at its reserves before its first
    stored swap, as the follower's pool book (loaded whole) counts them.

    `heal`: price the rounds again with the current code, the pools as for
    `fill` (and the enricher's reads of them, see `replay`): each chunk of
    rounds gets its ticks replaced and its swaps' values rewritten where
    they changed (Store.replace_ticks), so a reader sees a chunk before or
    after, never half of it. For ticks and values an older pricing stored
    (12-10: thin pools set prices)."""
    written = revalued = 0
    ts_first = ts_last = None
    t0 = last_log = time.monotonic()
    async for lo, hi, span, rows, values in replay(store, first, last, chunk,
                                                   whole=fill or heal):
        if heal:
            revalued += await store.replace_ticks(lo, hi, *span, rows, values)
            written += len(rows)
        elif fill:
            written += await store.fill_tick_extras(rows)
        else:
            await store.write_ticks(rows)
            written += len(rows)
        ts_first = span[0] if ts_first is None else ts_first
        ts_last = span[1]
        if time.monotonic() - last_log >= 30 or hi == last:
            extra = f", {revalued} swaps revalued" if heal else ""
            log.info("ticks at round %d: %d written%s, %.0f%% of %d..%d", hi, written, extra,
                     100 * (hi - first + 1) / (last - first + 1), first, last)
            last_log = time.monotonic()
    if ts_first is not None:
        await store.refresh_candles(ts_first, ts_last)
    log.info("ticks %d..%d done in %s", first, last, _hms(time.monotonic() - t0))
    return written


async def replay(store: Store, first: int, last: int, chunk: int = 2000, whole: bool = False):
    """Stored rounds first..last priced again from the database alone, a
    chunk of rounds at a time: yields (lo, hi, (ts_first, ts_last), ticks,
    swap values), the ticks as (round, block ts, Tick), the values as
    (swap, usd, ALGO/USD). Reads only.

    The pools start as they stood before `first`. `whole`: every stored
    pool counts, at its reserves before its first stored swap, from the
    start if it was there then, else from the block it was made in (as the
    follower's book counted it then), and reserves the enricher read from
    a pool itself (a deposit or a withdrawal moved them) apply from the
    round they were read on, as the follower took them then. Without the
    reads, a replay can't tell a pool drained since its last swap from a
    full one (12-10: 132 such pools); counting a pool before it was made
    priced days with it (12-10: AETF/HAY, made 12-08, put AETF, HOG and
    every fAsset 50% high on 12-04/05)."""
    bf = Backfill(None, store)   # its pool book and prices; nothing is read from algod
    bf.assets.load_rows(await store.load_assets())
    await bf._seed_pools(first, await store.block_ts(first))
    # (round, address, protocol, app, reserves, their round): seeded into
    # the book before the swaps of the blocks after `round`.
    events: list[tuple[int, str, int, int, dict[int, int], int]] = []
    if whole:
        meta = {p.address: p for p in await store.load_pools()}
        born = await store.pool_births(first)
        # A pool there before the stored history traded at some time we
        # can't know: it counts as traded at the start (not idle, as the
        # follower then counted it) until it goes idle like any other.
        start_ts = await store.block_ts(first) or 0
        for addr, (rnd, reserves) in (await store.pools_first_state()).items():
            p = meta.get(addr)
            if p is None or addr in bf.pools.pools or len(reserves) != 2:
                continue
            if addr in born:    # made in block born[addr]: there from its swaps on
                events.append((born[addr] - 1, addr, p.protocol_id, p.app_id, reserves, rnd - 1))
            else:
                bf.pools.seed(addr, p.protocol_id, p.app_id, reserves, rnd - 1)
                bf.pools.pools[addr].swap_ts = start_ts
        events += [(rnd, c.address, c.protocol_id, c.app_id,
                    {c.asset_a: c.reserve_a, c.asset_b: c.reserve_b}, rnd)
                   for rnd, c in await store.pool_corrections()]
        bf.prices.refresh()
    events.sort(key=lambda e: e[0], reverse=True)       # popped oldest first

    def correct(before: int) -> None:
        """Pools made, and reads made, before round `before` into the book."""
        while events and events[-1][0] < before:
            _, addr, proto, app, reserves, rnd = events.pop()
            bf.pools.seed(addr, proto, app, reserves, rnd)

    for lo in range(first, last + 1, chunk):
        hi = min(last, lo + chunk - 1)
        span = await store.block_span(lo, hi)
        if span is None:
            continue
        by_round: dict[int, list] = {}
        for s in await store.swaps_between(lo, hi, *span):
            by_round.setdefault(s.round, []).append(s)
        rows = []
        values = []
        for rnd in sorted(by_round):
            ss = by_round[rnd]
            correct(rnd)        # priced from the block's swaps on (Processor.apply)
            bf.proc.apply(ss)
            usd = [swap_usd(bf.prices, s) for s in ss]
            rows += [(rnd, ss[0].timestamp, t) for t in block_ticks(ss, usd, bf.prices)]
            values += [(s, u, bf.prices.algo_usd) for s, u in zip(ss, usd)]
        yield lo, hi, span, rows, values


def _hms(seconds: float) -> str:
    if seconds == float("inf"):
        return "?"
    s = int(seconds)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}"
