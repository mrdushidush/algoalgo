"""Past rounds from the indexer instead of whole blocks: only the DEX
venues' txns, ~10× less to download than the blocks they sit in.
adx.chain.indexed rebuilds blocks from them for the same decoders, so the
rows are the ones a block backfill stores.

Three steps, each one resumable:
1. `fetch`: each search, paged over the whole range, written to an archive
   on disk (gzip JSON lines, one file per SHARD rounds): the block headers
   (each round's time and txn counter), every call to the Tinyman V2
   validator, and every txn touching one of the other venues' pools
   (Tinyman V1.1, Pact, STAMM: the database's, every app Pact's and STAMM's
   factories made, and Pact's legacy pools). Each search's next page is
   saved in the manifest, so a stopped fetch goes on from there; a page
   fetched twice is read once.
2. `check`: rounds the database already holds, rebuilt and compared: every
   swap against the stored one, and each asset's hourly close against the
   stored ticks. Writes nothing.
3. `import`: the rounds stored as a backfill stores them, under the
   'history' cursor.

What differs from a block backfill: a swap's top_index is its intra-round
offset (which counts inner txns), and a block's txn count is 0 (not known).
Not covered: a pool of the other venues none of the searches listed (gone
before the database's first round, and made by none of those factories).

Nodely's quota counts per IP: fetch from another machine than the server.
"""

import asyncio
import gzip
import json
import logging
import os
import time
from collections import Counter, defaultdict
from dataclasses import asdict
from pathlib import Path
from statistics import median
from typing import Iterator

from algosdk.logic import get_application_address

from adx.chain.algod import Algod, BudgetExhausted
from adx.chain.indexed import rebuild
from adx.decode.swap import (PACT_V2_PROTOCOLS, PROTOCOL_PACT, PROTOCOL_PACT_STABLE,
                             PROTOCOL_TINYMAN_V1_1, STAMM_PROTOCOLS, Swap)
from adx.decode.tinyman_v2 import VALIDATOR_APP_ID as TINYMAN_V2_APP
from adx.market.pact_legacy import LEGACY_POOLS
from adx.market.pact_v2 import CREATOR as PACT_V2_CREATOR
from adx.market.pools import PACT_CREATORS, STAMM_CREATORS
from adx.pipeline import BlockData, Processor

log = logging.getLogger(__name__)

SHARD = 5000            # rounds a file (~3.9 h)
PAGE = 1000             # the indexer's largest page
HISTORY = "history"     # the import's cursor
OTHER_VENUES = ({PROTOCOL_TINYMAN_V1_1, PROTOCOL_PACT, PROTOCOL_PACT_STABLE}
                | STAMM_PROTOCOLS | PACT_V2_PROTOCOLS)


async def pool_addresses(idx: Algod, store=None) -> list[str]:
    """The other venues' pool addresses: every one the database holds,
    every app Pact's (both generations') and STAMM's creators made (one
    read a page), and Pact's legacy pools. An address that isn't a pool
    costs one search. (A Pact v2 pool's address sends its vault calls, so
    its search finds its swaps.)"""
    out: set[str] = set()
    if store is not None:
        out |= {p.address for p in await store.load_pools() if p.protocol_id in OTHER_VENUES}
    for creator in sorted(PACT_CREATORS | set(STAMM_CREATORS) | {PACT_V2_CREATOR}):
        token = None
        while True:
            params = {"creator": creator, "limit": PAGE, "include-all": "true"}
            if token:
                params["next"] = token
            page = await idx.get_json("/v2/applications", params) or {}
            apps = page.get("applications") or []
            out |= {get_application_address(a["id"]) for a in apps}
            token = page.get("next-token")
            if not apps or not token:
                break
    out |= {get_application_address(a) for a in LEGACY_POOLS}
    return sorted(out)


class Archive:
    """The indexer's answers for rounds first..last, on disk."""

    SAVE_EVERY = 15.0   # seconds between manifest writes while fetching

    def __init__(self, path: Path):
        self.path = Path(path)
        mp = self.path / "manifest.json"
        self.manifest: dict = json.loads(mp.read_text()) if mp.exists() else {}

    @property
    def first(self) -> int:
        return self.manifest["first"]

    @property
    def last(self) -> int:
        return self.manifest["last"]

    def save(self) -> None:
        self.path.mkdir(parents=True, exist_ok=True)
        tmp = self.path / "manifest.json.tmp"
        tmp.write_text(json.dumps(self.manifest))
        os.replace(tmp, self.path / "manifest.json")

    def plan(self, first: int, last: int, addresses: list[str]) -> None:
        """The searches for first..last (kept as they are if planned before)."""
        m = self.manifest
        if m and (m["first"], m["last"]) != (first, last):
            raise ValueError(f"{self.path} holds rounds {m['first']}..{m['last']}: "
                             f"use another --dir for {first}..{last}")
        m["first"], m["last"] = first, last
        queries = m.setdefault("queries", {})
        for key in ["headers", f"app:{TINYMAN_V2_APP}"] + [f"addr:{a}" for a in addresses]:
            queries.setdefault(key, {"next": None, "done": False, "rows": 0})
        self.save()

    def pending(self) -> list[str]:
        return [k for k, q in self.manifest.get("queries", {}).items() if not q["done"]]

    # -- fetch ------------------------------------------------------------

    async def fetch(self, idx: Algod, concurrency: int = 8) -> None:
        """Run every search not done yet; at the source's daily cap, wait
        for the next UTC day."""
        usage = self.manifest.setdefault("usage", {})
        u = idx.usage
        if usage.get("day") == u.day.isoformat():
            u.seed(u.day, usage.get("requests", 0), usage.get("bytes", 0))
        todo = self.pending()
        total = len(self.manifest["queries"])
        log.info("history fetch %d..%d: %d of %d searches to run", self.first, self.last,
                 len(todo), total)
        queue: asyncio.Queue[str] = asyncio.Queue()
        for k in todo:
            queue.put_nowait(k)
        t0 = time.monotonic()

        def checkpoint() -> None:
            self.manifest["usage"] = {"day": u.day.isoformat(), "requests": u.requests,
                                      "bytes": u.bytes}
            self.save()

        async def worker() -> None:
            while True:
                try:
                    key = queue.get_nowait()
                except asyncio.QueueEmpty:
                    return
                while True:
                    try:
                        await self._search(idx, key)
                        break
                    except BudgetExhausted as e:
                        checkpoint()
                        log.warning("history fetch paused until %s UTC: %s",
                                    time.strftime("%H:%M:%S", time.gmtime(e.until)), e.reason)
                        await asyncio.sleep(max(1.0, e.until - time.time()) + 5)

        async def saver() -> None:
            while True:
                await asyncio.sleep(self.SAVE_EVERY)
                checkpoint()
                left = len(self.pending())
                log.info("history fetch: %d of %d searches done, %d requests / %.2f GB today, %s",
                         total - left, total, u.requests, u.bytes / 1e9,
                         _hms(time.monotonic() - t0))

        save_task = asyncio.create_task(saver())
        try:
            await asyncio.gather(*(worker() for _ in range(concurrency)))
        finally:
            save_task.cancel()
            checkpoint()
        rows = sum(q["rows"] for k, q in self.manifest["queries"].items() if k != "headers")
        size = sum(f.stat().st_size for f in self.path.rglob("*.jsonl.gz"))
        log.info("history fetch done: %d txns (with repeats), %.2f GB on disk, %s",
                 rows, size / 1e9, _hms(time.monotonic() - t0))

    async def _search(self, idx: Algod, key: str) -> None:
        q = self.manifest["queries"][key]
        kind, _, arg = key.partition(":")
        if kind == "headers":
            path, field = "/v2/block-headers", "blocks"
            params = {"min-round": self.first - 1, "max-round": self.last}
        else:
            path, field = "/v2/transactions", "transactions"
            params = {"min-round": self.first, "max-round": self.last}
            if kind == "app":
                params["application-id"] = int(arg)
            else:
                params["address"] = arg
        while not q["done"]:
            p = {**params, "limit": PAGE}
            if q["next"]:
                p["next"] = q["next"]
            page = await idx.get_json(path, p) or {}
            rows = page.get(field) or []
            if rows:
                self._append(kind == "headers", rows)
                q["rows"] += len(rows)
            token = page.get("next-token")
            if rows and token:
                q["next"] = token
            else:
                q["done"], q["next"] = True, None

    def _append(self, headers: bool, rows: list[dict]) -> None:
        by_shard: dict[int, list[str]] = defaultdict(list)
        if headers:
            sub = "headers"
            for b in rows:
                by_shard[b["round"] // SHARD].append(
                    json.dumps([b["round"], b["timestamp"], b["txn-counter"]]))
        else:
            sub = "txns"
            for t in rows:
                by_shard[t["confirmed-round"] // SHARD].append(
                    json.dumps(t, separators=(",", ":")))
        d = self.path / sub
        d.mkdir(parents=True, exist_ok=True)
        for s, lines in by_shard.items():
            with gzip.open(d / f"{s:06d}.jsonl.gz", "at", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")

    # -- read -------------------------------------------------------------

    def _lines(self, sub: str, shard: int) -> Iterator[str]:
        f = self.path / sub / f"{shard:06d}.jsonl.gz"
        if f.exists():
            with gzip.open(f, "rt", encoding="utf-8") as fh:
                for line in fh:
                    if line.strip():
                        yield line

    def _headers(self, shard: int) -> dict[int, tuple[int, int]]:
        out = {}
        for line in self._lines("headers", shard):
            rnd, ts, tc = json.loads(line)
            out[rnd] = (ts, tc)
        return out

    def _roots(self, shard: int) -> dict[int, list[dict]]:
        """{round: its top-level txns}, each once."""
        seen: set[tuple[int, int]] = set()
        out: dict[int, list[dict]] = defaultdict(list)
        for line in self._lines("txns", shard):
            t = json.loads(line)
            k = (t["confirmed-round"], t["intra-round-offset"])
            if k not in seen:
                seen.add(k)
                out[k[0]].append(t)
        return out

    def blocks(self, lo: int, hi: int) -> Iterator[tuple[int, dict]]:
        """(round, block rebuilt) for every round lo..hi, oldest first."""
        left = self.pending()
        if left:
            raise RuntimeError(f"the fetch isn't finished: {len(left)} searches left "
                               f"(run `adx history fetch` again)")
        if not self.first <= lo <= hi <= self.last:
            raise ValueError(f"rounds {lo}..{hi} aren't all in the archive "
                             f"({self.first}..{self.last})")
        prev = self._headers((lo - 1) // SHARD).get(lo - 1)
        if prev is None:
            raise RuntimeError(f"no header for round {lo - 1} in the archive")
        prev_tc = prev[1]
        for s in range(lo // SHARD, hi // SHARD + 1):
            headers = self._headers(s)
            roots = self._roots(s)
            for rnd in range(max(lo, s * SHARD), min(hi, s * SHARD + SHARD - 1) + 1):
                h = headers.get(rnd)
                if h is None:
                    raise RuntimeError(f"no header for round {rnd} in the archive")
                ts, tc = h
                yield rnd, rebuild(rnd, ts, tc, prev_tc, roots.get(rnd, []))
                prev_tc = tc


async def _process(proc: Processor, rnd: int, blk: dict) -> BlockData:
    """A rebuilt block through the pipeline, retried until it goes through
    (a Pact or STAMM read that fails raises before anything is applied)."""
    delay = 3
    while True:
        try:
            return await proc.process_block(rnd, blk, txns=0)
        except BudgetExhausted as e:
            log.warning("paused until %s UTC: %s",
                        time.strftime("%H:%M:%S", time.gmtime(e.until)), e.reason)
            await asyncio.sleep(max(1.0, e.until - time.time()) + 5)
        except Exception:
            log.exception("round %d failed; retrying in %d s", rnd, delay)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 300)


def _fields(s: Swap) -> dict:
    d = asdict(s)
    d.pop("top_index")   # the intra-round offset here
    d.pop("order", None)  # decoder-only, not stored
    d.pop("raw", None)
    return d


async def check(archive: Archive, store, algod: Algod, lo: int, hi: int,
                chunk: int = 2000, warm: int = 0) -> dict:
    """Rounds lo..hi rebuilt and compared with what the database holds;
    writes nothing. Returns (and logs) the counts. `warm`: as for
    import_rounds, rounds before lo run through first, uncompared."""
    from adx.backfill import Backfill

    start = max(archive.first, lo - max(warm, 0))
    bf = Backfill(algod, store)
    await bf._prepare()
    head = archive._headers(start // SHARD).get(start)
    await bf._seed_pools(start, head[0] if head else None)
    n = Counter()
    fields = Counter()
    examples: list[str] = []
    usd_gaps: list[float] = []
    ours_close: dict[tuple[int, int], tuple[int, float]] = {}
    stored_close: dict[tuple[int, int], tuple[int, float]] = {}

    async def compare(batch: list[BlockData]) -> None:
        a, b = batch[0].round, batch[-1].round
        span = await store.block_span(a, b)
        stored = await store.swaps_between(a, b, *span) if span else []
        ours = {s.offset: s for d in batch for s in d.swaps}
        theirs = {s.offset: s for s in stored}
        # Each swap's USD value, ours vs stored (both priced, or both not).
        stored_usd = await store.swap_usd_between(a, b, *span) if span else {}
        for d in batch:
            for s, usd in zip(d.swaps, d.usd):
                if s.offset not in stored_usd:
                    continue
                y = stored_usd[s.offset]
                if (usd is None) != (y is None):
                    n["usd_priced_on_one_side"] += 1
                elif usd is not None and y:
                    usd_gaps.append(abs(usd / y - 1))
        n["stored"] += len(theirs)
        n["rebuilt"] += len(ours)
        for off in sorted(theirs.keys() - ours.keys()):
            n["missing"] += 1
            if len(examples) < 12:
                s = theirs[off]
                examples.append(f"missing: round {s.round} offset {off} protocol "
                                f"{s.protocol_id} pool {s.pool[:8]}")
        for off in sorted(ours.keys() - theirs.keys()):
            n["extra"] += 1
            if len(examples) < 12:
                s = ours[off]
                examples.append(f"extra: round {s.round} offset {off} protocol "
                                f"{s.protocol_id} pool {s.pool[:8]}")
        for off in ours.keys() & theirs.keys():
            x, y = _fields(ours[off]), _fields(theirs[off])
            diff = [k for k in x if x[k] != y.get(k)]
            if diff:
                n["differ"] += 1
                fields.update(diff)
                if len(examples) < 12:
                    examples.append(f"differs: offset {off}: "
                                    + ", ".join(f"{k} {x[k]!r} vs {y.get(k)!r}" for k in diff))
            else:
                n["same"] += 1
        hour = {d.round: d.ts // 3600 for d in batch}
        for d in batch:
            for t in d.ticks:
                ours_close[(t.asset, d.ts // 3600)] = (d.round, t.usd)
        if span:
            for rnd, asset, usd in await store.ticks_between(a, b, *span):
                k = (asset, hour[rnd])
                if k not in stored_close or stored_close[k][0] < rnd:
                    stored_close[k] = (rnd, usd)

    batch: list[BlockData] = []
    t0 = last_log = time.monotonic()
    for rnd, blk in archive.blocks(start, hi):
        data = await _process(bf.proc, rnd, blk)
        if rnd < lo:
            continue          # warming up
        batch.append(data)
        if len(batch) >= chunk or rnd == hi:
            await compare(batch)
            batch = []
        if time.monotonic() - last_log >= 30:
            log.info("check at round %d (%.0f%%)", rnd, 100 * (rnd - lo + 1) / (hi - lo + 1))
            last_log = time.monotonic()

    # Hourly closes: each asset's last price in each hour, ours vs stored.
    listed = {a for a in {k[0] for k in stored_close}
              if (x := bf.assets.get(a)) is not None and getattr(x, "listed", False)}
    gaps = {"all": [], "listed": []}
    for k in ours_close.keys() & stored_close.keys():
        y = stored_close[k][1]
        if y > 0:
            g = abs(ours_close[k][1] / y - 1)
            gaps["all"].append(g)
            if k[0] in listed:
                gaps["listed"].append(g)
    closes = {}
    for name, g in gaps.items():
        if g:
            g.sort()
            closes[name] = {"hours": len(g), "median": median(g), "p99": g[int(0.99 * (len(g) - 1))],
                            "max": g[-1], "over_1pct": sum(1 for x in g if x > 0.01)}
    if usd_gaps:
        usd_gaps.sort()
        closes["swap_usd"] = {"swaps": len(usd_gaps), "median": median(usd_gaps),
                              "p99": usd_gaps[int(0.99 * (len(usd_gaps) - 1))],
                              "max": usd_gaps[-1],
                              "over_1pct": sum(1 for x in usd_gaps if x > 0.01)}
    report = {"rounds": hi - lo + 1, **n, "fields": dict(fields),
              "closes_only_ours": len(ours_close.keys() - stored_close.keys()),
              "closes_only_stored": len(stored_close.keys() - ours_close.keys()),
              "closes": closes, "examples": examples,
              "seconds": round(time.monotonic() - t0)}
    log.info("check %d..%d: %s", lo, hi, json.dumps(report, indent=1))
    return report


async def import_rounds(archive: Archive, store, algod: Algod, lo: int, hi: int,
                        batch_seconds: float = 2.0, duty: float = 0.5,
                        cursor: str = HISTORY, warm: int = 0) -> None:
    """Store rounds lo..hi from the archive, as a backfill stores blocks,
    saving progress under `cursor` (target hi).

    `duty`: the share of the time the database spends on our writes at most.
    After each write (and candle refresh), wait so long that it stays there,
    leaving the rest to the live app writing the same database.

    `warm`: first run this many rounds before lo through the pipeline
    without writing them, so the pools and prices stand as they did at lo.
    For several imports at once over parts of the archive (each with its
    own cursor): a part's first rounds then get the USD values a single
    run would have given them."""
    from adx.backfill import Backfill, _hms as hms

    start = max(archive.first, lo - max(warm, 0))
    bf = Backfill(algod, store)
    await bf._prepare()
    head = archive._headers(start // SHARD).get(start)
    await bf._seed_pools(start, head[0] if head else None)
    log.info("history import %d..%d (%d rounds, %d warm-up rounds before it), %d pools "
             "known before it, cursor %r", lo, hi, hi - lo + 1, lo - start,
             len(bf.pools.pools), cursor)
    batch: list[BlockData] = []
    touched: set[str] = set()
    span: list[int] = []      # block times written since the last candle refresh
    t0 = last_write = last_log = time.monotonic()
    for rnd, blk in archive.blocks(start, hi):
        data = await _process(bf.proc, rnd, blk)
        if rnd < lo:
            continue          # warming up: the pools and prices move, nothing is written
        batch.append(data)
        touched |= data.pools
        now = time.monotonic()
        if rnd == hi or now - last_write >= batch_seconds:
            new_assets = bf.assets.unsaved()
            delay = 5
            while True:   # one transaction: a write that failed wrote nothing
                try:
                    w0 = time.monotonic()
                    await store.write(batch, [bf.pools.pools[a] for a in touched], new_assets,
                                      cursor=cursor, target=hi)
                    await _rest(time.monotonic() - w0, duty)
                    break
                except Exception:
                    log.exception("history import: writing rounds %d..%d failed; retrying "
                                  "in %d s", batch[0].round, rnd, delay)
                    await asyncio.sleep(delay)
                    delay = min(delay * 2, 300)
            bf.assets.mark_saved(new_assets)
            span = [min(span[:1] + [batch[0].ts]), batch[-1].ts]
            batch, touched = [], set()
            if span[1] - span[0] >= REFRESH_SECONDS:
                await refresh(store, *span, duty=duty)   # the candles fill in as it goes
                span = []
            # The next batch gathers batch_seconds of processing: counted from
            # before the write and the rest, a write slower than half of it
            # left one round a batch, each paying the write's round trips.
            last_write = time.monotonic()
        if now - last_log >= 30 or rnd == hi:
            done = rnd - lo + 1
            rate = done / max(now - t0, 1e-9)
            log.info("history import at round %d: %d/%d (%.1f%%), %.0f rounds/s, ETA %s",
                     rnd, done, hi - lo + 1, 100 * done / (hi - lo + 1), rate,
                     hms((hi - rnd) / rate if rate else float("inf")))
            last_log = now
    # Once more over the whole archive up to here: a run stopped and resumed
    # left the rounds between its last refresh and the stop unrefreshed.
    whole = await store.block_span(archive.first, hi)
    if whole:
        await refresh(store, *whole, duty=duty)
    log.info("history import %d..%d done in %s", lo, hi, hms(time.monotonic() - t0))


REFRESH_SECONDS = 2 * 86400


async def _rest(busy: float, duty: float) -> None:
    if 0 < duty < 1:
        await asyncio.sleep(busy * (1 / duty - 1))


async def refresh(store, ts_first: int, ts_last: int, duty: float = 1.0) -> None:
    """The candles over block times ts_first..ts_last, two days a call
    (each call within the database's command timeout), each retried."""
    t = ts_first
    while t <= ts_last:
        u = min(ts_last, t + REFRESH_SECONDS)
        delay = 5
        while True:
            try:
                w0 = time.monotonic()
                await store.refresh_candles(t, u)
                await _rest(time.monotonic() - w0, duty)
                break
            except Exception:
                log.exception("refreshing candles %d..%d failed; retrying in %d s", t, u, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 300)
        t = u + 1


def _hms(seconds: float) -> str:
    s = int(seconds)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}"
