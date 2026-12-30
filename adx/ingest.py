"""Follow the chain block by block, store it, and feed the live market.

Rounds are processed strictly in order. While behind the tip the blocks are
fetched several at a time; once caught up, one long-poll per round.

With a database, each round is stored together with the follower's cursor
before the page sees it, so a restart resumes at the next round: the live
state (the last hour) is rebuilt from the database in a second or two, and
the rounds missed while down are caught up from the chain. A stop longer
than `max_catchup_rounds` restarts near the tip instead; `adx gaps` lists
what was skipped and `adx backfill --gaps` fills it.

Without a database, everything is in memory and a start replays the
warm-start window from the chain.
"""

import asyncio
import json
import logging
import time
from collections import deque
from pathlib import Path

import asyncpg

from adx.chain.algod import Algod, BudgetExhausted
from adx.db.store import FOLLOW, Store
from adx.decode.swap import PROTOCOL_TINYMAN_V2
from adx.market.assets import AssetBook
from adx.market.live import WINDOW_MIN, LiveMarket
from adx.market.names import Names, NfdClient
from adx.market.pact_v2 import PactV2Apps
from adx.market.pools import PactApps, PoolBook, StammApps
from adx.market.prices import Prices
from adx.pipeline import Processor

log = logging.getLogger(__name__)

ROUND_SECONDS = 2.8
# Within this many rounds of the tip, blocks go out to the page as they come.
LIVE_LAG = 3
# A round the source says exists but the node that answered doesn't have yet
# (one behind a balancer, or the fallback a block behind): ask again after this.
NOT_YET_SECONDS = 0.5
# A follower whose last block is older than this (chain time) isn't live,
# whatever stopped it: a source outage, a round that keeps failing, a pause
# at the day's budget, a crash. Blocks come every ~2.8 s.
STALE_SECONDS = 30
# Errors a round brings with it: code that trips over its contents, or a
# value the database refuses. Trying again won't help, so after this many
# tries (~20 s) the round is left out and the follower goes on: one odd txn
# must not stop the page for good. The round shows in /health and in `adx
# gaps`, and `adx backfill --gaps` stores it once the code can. Errors of the
# source or the database itself (timeouts, lost connections) are none of
# these: the round waits for them.
BAD_ROUND = (TypeError, ValueError, LookupError, ArithmeticError, AttributeError,
             asyncpg.DataError, asyncpg.IntegrityConstraintViolationError)
SKIP_AFTER = 4
# This many left out in a row is no odd round but a bug of ours: stop there,
# as before, rather than drop everything that follows.
SKIP_RUN = 20
# A rebuild replays a little more than the page's hour, so the price an
# hour ago is there too.
REBUILD_SECONDS = (WINDOW_MIN + 5) * 60
# Seeds ALGO/USD before the first USDC swap: Tinyman's USDC/ALGO pool.
USDC_ALGO_POOL = "2PIFZW53RHCSFSYMCFUBW4XOCXOMB7XOYQSQ6KGT3KVGJTL4HM6COZRNMM"
TINYMAN_VALIDATOR = 1002541853


class Hub:
    """Fan-out of serialized events to websocket clients. A client that
    falls behind by a queue's worth is dropped rather than slowing others."""

    def __init__(self, queue_size: int = 64):
        self._clients: set[asyncio.Queue] = set()
        self._size = queue_size

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(self._size)
        self._clients.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._clients.discard(q)

    def __len__(self) -> int:
        return len(self._clients)

    def publish(self, event: dict) -> None:
        if not self._clients:
            return
        data = json.dumps(event, separators=(",", ":"))
        for q in list(self._clients):
            try:
                q.put_nowait(data)
            except asyncio.QueueFull:
                self._clients.discard(q)
                while not q.empty():
                    q.get_nowait()
                q.put_nowait(None)  # tells the reader to close


class Ingest:
    def __init__(self, algod: Algod, data_dir: Path, warm_start_seconds: int,
                 concurrency: int = 6, store: Store | None = None,
                 max_catchup_rounds: int = 30_857, donation_address: str = "",
                 nfd_names: bool = False):
        self.algod = algod
        self.store = store
        self.assets = AssetBook(algod, None if store else data_dir / "assets.json")
        self.pools = PoolBook()
        self.pact = PactApps(algod)
        self.stamm = StammApps(algod)
        self.pact_v2 = PactV2Apps(algod)
        self.prices = Prices(self.pools, self._decimals, self.assets.decimals_known)
        self.proc = Processor(self.assets, self.pools, self.pact, self.prices,
                              frozenset({donation_address}) if donation_address else frozenset(),
                              stamm=self.stamm, pact_v2=self.pact_v2)
        self.social = None      # adx.social.Social, set by the API: donations, people here
        self.market = LiveMarket(self.assets, self.prices)
        # Who's who on the tape: our labels, known apps, pools, NFD names.
        self.names = Names(self.pools, self.assets, donation_address,
                           client=NfdClient() if nfd_names else None)
        self.hub = Hub()
        self._warm_rounds = int(warm_start_seconds / ROUND_SECONDS)
        self._concurrency = concurrency
        self._max_catchup = max_catchup_rounds
        self.tip = 0
        self.round = 0
        self.live = False
        self.last_ts = 0        # chain time of the last block taken
        self.started = time.time()
        self.blocks_done = 0
        self.source = ""        # where the page's history came from: "database" or "chain"
        self.resumed_from: int | None = None
        self.paused_until: float | None = None   # the day's source budget is spent
        # Rounds left out because they kept failing (BAD_ROUND).
        self.skipped = 0
        self.last_skipped: deque[int] = deque(maxlen=10)
        self._skips_in_row = 0
        self._bad_round = 0        # the round failing now, and how often it has
        self._bad_tries = 0

    def status(self, now: float | None = None) -> dict:
        """Where the follower is. `tip` is the newest round the source told
        us of, so it stops with the follower: `age` (seconds since the last
        block taken, chain time) is what shows a stop, and from
        STALE_SECONDS on `lag` counts the rounds made since then and `live`
        is false. Before the first block, `age` is None."""
        now = time.time() if now is None else now
        age = max(0, int(now - self.last_ts)) if self.last_ts else None
        lag = max(0, self.tip - self.round)
        stale = age is None or age > STALE_SECONDS
        if stale and age is not None:
            lag = max(lag, int(age / ROUND_SECONDS))
        return {"round": self.round, "tip": self.tip, "lag": lag, "age": age,
                "live": self.live and not stale}

    def snapshot(self) -> dict:
        """The page's whole state: the market's last hour, plus who's here
        and the donation tally."""
        snap = self.market.snapshot()
        snap["warming"] = not self.live
        if self.social is not None:
            snap["social"] = self.social.public()
            snap["donate"] = self.social.donate_public()
        snap["names"] = self.names_of(snap)
        return snap

    def names_of(self, msg: dict, lookup: bool = True) -> dict:
        """Names for a snapshot's or block's addresses: traders, senders
        and receivers (looked up on NFD when unknown), loan escrows (only
        names we know: an escrow has no NFD), donors."""
        people = {t["trader"] for t in msg.get("trades", ())}
        people |= {e["actor"] for e in msg.get("events", ())}
        people |= {e["to"] for e in msg.get("events", ()) if e.get("to")}
        donate = msg.get("donate") or {}
        people |= {d["sender"] for d in donate.get("recent", ())}
        escrows = {e["escrow"] for e in msg.get("events", ()) if e.get("escrow")}
        out = self.names.of(escrows, lookup=False)
        out.update(self.names.of(people, lookup=lookup))
        return out

    def _donation(self, e) -> "Donation":
        from adx.social import Donation
        usd = self.prices.value_usd(((e.asset, e.amount),))
        return Donation(e.offset, e.round, e.ts, e.actor, e.asset,
                        e.amount / 10 ** self._decimals(e.asset), usd)

    def _decimals(self, asset_id: int) -> int:
        a = self.assets.get(asset_id)
        return a.decimals if a is not None else 0

    # -- start ------------------------------------------------------------

    async def _seed_algo_usd(self) -> None:
        try:
            st = await self.algod.local_state(USDC_ALGO_POOL, TINYMAN_VALIDATOR)
            if st:
                self.pools.seed(USDC_ALGO_POOL, PROTOCOL_TINYMAN_V2, TINYMAN_VALIDATOR, {
                    st["asset_1_id"]: st["asset_1_reserves"],
                    st["asset_2_id"]: st["asset_2_reserves"],
                })
                await self.assets.ensure([st["asset_1_id"]])
                self.prices.refresh()
                log.info("ALGO/USD seeded at %.5f", self.prices.algo_usd or 0)
        except Exception as e:
            log.warning("seeding ALGO/USD failed: %s", e)

    async def _start_round(self) -> int:
        """Where following starts; rebuilds the live state on the way."""
        if self.store is not None:
            cur = await self.store.cursor(FOLLOW)
            if (cur is not None and self.tip - cur.round <= self._max_catchup
                    and await self.rebuild(cur.round)):
                self.resumed_from = cur.round
                return cur.round + 1
            for p in await self.store.load_pools():
                self.pools.add(p)
            await self.assets.ensure({a for p in self.pools.pools.values()
                                      for a in (p.asset_a, p.asset_b)})
            self.prices.refresh(int(time.time()))
            if cur is not None:
                log.warning(
                    "stored up to round %d, %d rounds behind the tip (more than %d): "
                    "restarting near the tip; `adx backfill --gaps` fills the rest",
                    cur.round, self.tip - cur.round, self._max_catchup)
        if self.prices.algo_usd is None:
            await self._seed_algo_usd()
        self.source = "chain"
        return max(1, self.tip - self._warm_rounds)

    async def rebuild(self, last: int) -> bool:
        """The live state as of round `last`, from the database alone: pools
        as they stood an hour and five minutes before it, then every stored
        block since, replayed through the market. False if `last` isn't
        stored (nothing changed then)."""
        t0 = time.monotonic()
        end_ts = await self.store.block_ts(last)
        if end_ts is None:
            log.warning("round %d isn't stored: can't rebuild from it", last)
            return False
        blocks = await self.store.blocks_since(end_ts - REBUILD_SECONDS, last)
        first = blocks[0]
        pools = await self.store.load_pools()
        swaps = await self.store.swaps_between(first.round, last, first.ts, end_ts)
        # Pools that swapped in the window start where their last swap before
        # it left them. One that didn't keeps its stored state: reserves read
        # from its own state (adx.market.enrich), newer than any swap of it.
        traded = {s.pool for s in swaps}
        moved = [p.address for p in pools if p.round >= first.round and p.address in traded]
        before = await self.store.pools_before(moved, first.round, first.ts)
        for p in pools:
            if p.round >= first.round and p.address in traded:
                prior = before.get(p.address)
                if prior is None:
                    continue  # first traded inside the window: unknown until then
                p.round, res, p.ts = prior
                p.swap_ts = p.ts
                p.reserve_a, p.reserve_b = res.get(p.asset_a, 0), res.get(p.asset_b, 0)
            self.pools.add(p)
        # Pact pools aren't vouched for by the database: each is checked
        # again (one read) the first time it trades after a start.
        await self.assets.ensure({a for p in pools for a in (p.asset_a, p.asset_b)})
        self.prices.refresh(first.ts)
        self.market.seed(first.ts)
        by_round: dict[int, list] = {}
        for s in swaps:
            by_round.setdefault(s.round, []).append(s)
        for b in blocks:
            ss = by_round.get(b.round, [])
            self.proc.apply(ss)
            self.market.on_block(b.round, b.ts, b.txns, ss)
        self.round = last
        self.last_ts = end_ts
        self.blocks_done = len(blocks)
        self.source = "database"
        log.info("rebuilt the last %d min from the database: %d blocks, %d swaps, "
                 "%d pools, in %.1f s", (end_ts - first.ts) // 60, len(blocks), len(swaps),
                 len(self.pools.pools), time.monotonic() - t0)
        return True

    # -- follow -----------------------------------------------------------

    async def _save_usage(self) -> None:
        u = self.algod.usage
        if self.store is not None:
            try:
                await self.store.save_usage(u.day, FOLLOW, u.requests, u.bytes)
            except Exception as e:
                log.warning("saving source usage failed: %s", e)

    async def _pause(self, e: BudgetExhausted) -> None:
        self.paused_until = e.until
        self.live = False
        log.warning("pausing until %s UTC: %s (today: %d requests, %.2f GB)",
                    time.strftime("%H:%M:%S", time.gmtime(e.until)), e.reason,
                    self.algod.usage.requests, self.algod.usage.bytes / 1e9)
        await self._save_usage()
        await asyncio.sleep(max(1.0, e.until - time.time()) + 5)
        self.paused_until = None

    async def run(self) -> None:
        errors = 0
        while True:
            # A failing source or database at start is retried like one
            # while following: before, it ended the task and the API went on
            # serving an empty page, unlogged.
            try:
                if self.store is not None:
                    u = self.algod.usage
                    requests, nbytes = (await self.store.usage(u.day)).get(FOLLOW, (0, 0))
                    u.seed(u.day, requests, nbytes)
                await self.assets.load_public_list()
                if self.store is not None:
                    self.assets.load_rows(await self.store.load_assets())
                self.tip = await self.algod.last_round()
                rnd = await self._start_round()
                break
            except asyncio.CancelledError:
                raise
            except BudgetExhausted as e:
                await self._pause(e)
            except Exception:
                errors += 1
                delay = min(3 * 2 ** (errors - 1), 300)
                log.exception("ingest start failed; retrying in %d s", delay)
                await asyncio.sleep(delay)
        self.live = self.tip - (rnd - 1) <= LIVE_LAG
        log.info("following from round %d (tip %d)", rnd, self.tip)
        last_save = last_usage = 0.0
        errors = 0
        while True:
            try:
                if time.time() - last_usage > 60:
                    await self._save_usage()
                    last_usage = time.time()
                if rnd > self.tip:
                    self.tip = await self.algod.wait_after(self.tip)
                    continue
                end = min(self.tip, rnd + self._concurrency * 4 - 1)
                sem = asyncio.Semaphore(self._concurrency)

                async def fetch(r: int) -> bytes | None:
                    async with sem:
                        return await self.algod.block(r)

                tasks = [asyncio.create_task(fetch(r)) for r in range(rnd, end + 1)]
                try:
                    for r, task in zip(range(rnd, end + 1), tasks):
                        raw = await task
                        if raw is None:  # not made yet at this node
                            await asyncio.sleep(NOT_YET_SECONDS)
                            break
                        try:
                            await self._handle(r, raw)
                            self._skips_in_row = 0
                        except BAD_ROUND as e:
                            if not self._leave_out(r, e):
                                raise
                        rnd = r + 1
                finally:
                    for t in tasks:
                        t.cancel()
                if self.store is None and time.time() - last_save > 10:
                    self.assets.save()
                    last_save = time.time()
                errors = 0
            except asyncio.CancelledError:
                raise
            except BudgetExhausted as e:
                await self._pause(e)
            except Exception:
                errors += 1
                delay = min(3 * 2 ** (errors - 1), 300)  # don't hammer a failing source
                log.exception("ingest error at round %d; retrying in %d s", rnd, delay)
                await asyncio.sleep(delay)

    def _leave_out(self, rnd: int, e: Exception) -> bool:
        """Whether to go on without a round that failed on its own contents
        (BAD_ROUND): after SKIP_AFTER tries, but not SKIP_RUN in a row."""
        if rnd != self._bad_round:
            self._bad_round, self._bad_tries = rnd, 0
        self._bad_tries += 1
        if self._bad_tries < SKIP_AFTER or self._skips_in_row >= SKIP_RUN:
            return False
        self._skips_in_row += 1
        self.skipped += 1
        self.last_skipped.append(rnd)
        log.error("round %d LEFT OUT after %d tries (%s): `adx gaps` lists it, `adx backfill "
                  "--gaps` stores it once the code can", rnd, self._bad_tries, type(e).__name__,
                  exc_info=e)
        return True

    async def _handle(self, rnd: int, raw: bytes) -> None:
        data = await self.proc.process(rnd, raw)
        if self.store is not None:
            # Stored (with the cursor) before the page sees it: a failure
            # here retries the round, and the market never counts it twice.
            new_assets = self.assets.unsaved()
            await self.store.write([data], [self.pools.pools[a] for a in data.pools],
                                   new_assets, cursor=FOLLOW)
            self.assets.mark_saved(new_assets)
        # Only ALGO and listed assets count: a made-up token sent to the
        # address would otherwise show up as a gift, at its made-up price.
        gifts = [e for e in data.events
                 if e.kind == "donation" and self.assets.vouched(e.asset)]
        if gifts and self.social is not None:
            try:
                await self.social.record_donations([self._donation(e) for e in gifts])
            except Exception:
                # The page still shows it from the block; only the tally misses it.
                log.exception("could not record %d donation(s) at round %d", len(gifts), rnd)
        event = self.market.on_block(rnd, data.ts, data.txns, data.swaps, data.events)
        if self.social is not None:
            event["social"] = self.social.public()
        # Catching up, nothing is looked up: those blocks never reach a page.
        event["names"] = self.names_of(event, lookup=self.tip - rnd <= LIVE_LAG)
        self.round = rnd
        self.last_ts = data.ts
        self.blocks_done += 1
        was_live = self.live
        self.live = self.tip - rnd <= LIVE_LAG
        if self.live and not was_live:
            log.info("live at round %d", rnd)
            self.hub.publish(self.snapshot())
        elif self.live:
            self.hub.publish(event)
