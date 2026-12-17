"""What the Vestige-compatible API serves beyond what swaps tell us, read
from the chain once and kept in the database (adx.api.compat reads it):

- each asset's role addresses (manager, reserve, freeze, clawback) and its
  creation: one indexer lookup (`created-at-round`), then that round's
  block time, from our own blocks or a header read;
- what each asset's reserve address holds of it, read again a day later:
  circulating supply is the total less that (the supply an issuer hasn't
  handed out stays with its reserve); and ALGO's own, the ledger's money
  in accounts, every hour;
- each pool's LP token, LP supply and swap fee: one read of the pool's own
  state (Tinyman: the pool account's local state in its validator app;
  Pact (both generations) and STAMM: the pool app's globals; Pact's
  concentrated pools have no LP token, only a fee), and its LP token's
  creation, as above.
  Deposits and withdrawals move a pool's LP supply and reserves, and we
  don't decode them, so every pool is read again a day after its last
  read. The same read gives its reserves: a pool that hasn't swapped in
  the last few rounds takes them (book and database), so one drained
  without a swap since stops counting as full.

The reads are paced and metered on their own daily budget, so they never
take the follower's share of the source's quota: a few thousand once after
the deploy (busiest assets and deepest pools first), then a handful a day.
"""

import asyncio
import logging
import time

from adx.chain.algod import Algod, BudgetExhausted
from adx.db.store import Store
from adx.decode.swap import (PACT_V2_PROTOCOLS, PROTOCOL_PACT, PROTOCOL_PACT_CL,
                             PROTOCOL_PACT_STABLE, PROTOCOL_PACT_WEIGHTED, PROTOCOL_TINYMAN_V1_1,
                             PROTOCOL_TINYMAN_V2, STAMM_PROTOCOLS)
from adx.market.pact_v2 import WEIGHT_ONE, weighted_reserves
from adx.market.pools import Pool

log = logging.getLogger(__name__)

# The address an unset role shows on the indexer (algod leaves it out).
ZERO_ADDRESS = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ"
ROLES = ("manager", "reserve", "freeze", "clawback")
# Tinyman 1.1 charges 0.3% on every pool (its pools keep no fee setting).
TINYMAN_V1_FEE_PPM = 3000
# STAMM's fee tiers, by the character their globals carry (t<c>_ra ...):
# fixed in the contract, not kept in state. Tier "p" (first generation only)
# takes no fee beyond its 1-unit floor.
STAMM_TIER_FEE_PPM = {"0": 300, "1": 1000, "2": 3000, "3": 10_000, "4": 30_000, "p": 0}
# Every pool's state, and every reserve's holding, is read again a day
# after its last read.
STALE_AFTER = 86_400
# ALGO in accounts is read again after this many seconds.
MONEY_EVERY = 3600
# After a failed read, an asset or pool waits this long before the next try.
RETRY_AFTER = 3600
# Reserves read from a pool's state replace the book's only if the pool
# hasn't swapped in this many rounds (its swaps carry exact reserves).
QUIET_ROUNDS = 3
# Seconds between looks while pools wait for the follower to be live.
WAIT_LIVE = 10


def role(addr: str | None) -> str | None:
    """A role address, or None if unset."""
    return addr if addr and addr != ZERO_ADDRESS else None


def stamm_tier(state: dict) -> str | None:
    """A STAMM pool's deepest tier (most of asset aa), whose LP token and
    fee stand for the pool's; the first tier with an LP token if none holds
    any. None without tiers."""
    tiers = [c for c in STAMM_TIER_FEE_PPM if isinstance(state.get(f"t{c}_la"), int)]
    if not tiers:
        return None
    return max(tiers, key=lambda c: (int(state.get(f"t{c}_ra") or 0), -tiers.index(c)))


def pool_state_info(protocol_id: int, state: dict | None) -> tuple[int, int, int | None] | None:
    """(LP token id, LP tokens issued, fee in parts per million) from a
    pool's state: Tinyman's local state in its validator, Pact's and
    STAMM's globals (STAMM: of its deepest tier, each tier has its own LP
    token and fee). None if there's no such state (a pool closed out, an
    app deleted)."""
    if not state:
        return None
    if protocol_id in STAMM_PROTOCOLS:
        c = stamm_tier(state)
        if c is None:
            return None
        return int(state[f"t{c}_la"]), int(state.get(f"t{c}_lp") or 0), STAMM_TIER_FEE_PPM[c]
    if protocol_id == PROTOCOL_TINYMAN_V2:
        if "pool_token_asset_id" not in state:
            return None
        share = state.get("total_fee_share")
        return (int(state["pool_token_asset_id"]), int(state.get("issued_pool_tokens", 0)),
                None if share is None else int(share) * 100)
    if protocol_id == PROTOCOL_TINYMAN_V1_1:
        if "lt" not in state:
            return None
        return int(state["lt"]), int(state.get("ilt", 0)), TINYMAN_V1_FEE_PPM
    if protocol_id in (PROTOCOL_PACT, PROTOCOL_PACT_STABLE):
        if "LTID" not in state:
            return None
        cfg = state.get("CONFIG")
        bps = state.get("FEE_BPS")
        if isinstance(cfg, bytes) and len(cfg) >= 24:
            bps = int.from_bytes(cfg[16:24], "big")    # primary, secondary, fee: 8 bytes each
        return (int(state["LTID"]), int(state.get("L", 0)),
                None if bps is None else int(bps) * 100)
    if protocol_id == PROTOCOL_PACT_WEIGHTED:
        if not isinstance(state.get("lp_asset"), int):
            return None
        bps = state.get("swap_fee_bps")
        return (state["lp_asset"], int(state.get("issued_lp") or 0),
                None if bps is None else int(bps) * 100)
    if protocol_id == PROTOCOL_PACT_CL:
        # Positions per tick range, no LP token: only the fee.
        if not isinstance(state.get("fee_bps"), int):
            return None
        return 0, 0, state["fee_bps"] * 100
    return None


def pool_state_reserves(p: Pool, state: dict | None) -> tuple[int, int] | None:
    """(reserve_a, reserve_b) from a pool's state, from the keys the swap
    decoders read (adx.decode). None if they aren't there: a missing state
    never zeroes a pool (a drained Tinyman pool keeps its local state, at 0)."""
    if not state:
        return None
    if p.protocol_id == PROTOCOL_TINYMAN_V2:
        keys = ("asset_1_reserves", "asset_2_reserves")    # the higher id first
    elif p.protocol_id == PROTOCOL_TINYMAN_V1_1:
        keys = ("s1", "s2")
    elif p.protocol_id in (PROTOCOL_PACT, PROTOCOL_PACT_STABLE):
        cfg = state.get("CONFIG")
        if not isinstance(cfg, bytes) or len(cfg) < 16 or "A" not in state or "B" not in state:
            return None
        # "A" holds the primary asset (CONFIG's first 8 bytes), "B" the secondary.
        res = {int.from_bytes(cfg[0:8], "big"): int(state["A"]),
               int.from_bytes(cfg[8:16], "big"): int(state["B"])}
        if set(res) != {p.asset_a, p.asset_b}:
            return None
        return res[p.asset_a], res[p.asset_b]
    elif p.protocol_id in STAMM_PROTOCOLS:
        # xa / xb: every tier's reserves of aa / ab (aa < ab: asset_b, asset_a).
        if (state.get("aa"), state.get("ab")) != (p.asset_b, p.asset_a):
            return None
        keys = ("xb", "xa")
    elif p.protocol_id == PROTOCOL_PACT_WEIGHTED:
        # Its counters of asset_a / asset_b (Pact's order), as stored: an
        # even pool's (adx.market.pact_v2).
        names = ("asset_a", "asset_b", "reserve_a", "reserve_b")
        if any(not isinstance(state.get(k), int) for k in names):
            return None
        if {state["asset_a"], state["asset_b"]} != {p.asset_a, p.asset_b}:
            return None
        ra, rb = weighted_reserves(state["reserve_a"], state["reserve_b"],
                                   int(state.get("weight_a") or WEIGHT_ONE // 2))
        res = {state["asset_a"]: ra, state["asset_b"]: rb}
        return res[p.asset_a], res[p.asset_b]
    else:
        # Pact's concentrated pools: their holdings come from the swaps'
        # registry (adx.market.pact_v2), not from their globals.
        return None
    if any(not isinstance(state.get(k), int) for k in keys):
        return None
    return state[keys[0]], state[keys[1]]


class Enricher:
    def __init__(self, store: Store, algod: Algod, indexer: Algod, pace: float = 0.5,
                 idle: float = 300.0, batch: int = 20, follower=None):
        self.store = store
        self.algod = algod          # its own client: its own daily budget
        self.indexer = indexer
        self.pace = pace            # seconds between reads
        self.idle = idle            # seconds between looks when nothing is left
        self.batch = batch
        # The live follower (adx.ingest.Ingest: .pools, .round, .live), whose
        # book takes reserves read here. None: they're not applied.
        self.follower = follower
        self.done = {"assets": 0, "holdings": 0, "pools": 0, "reserves": 0, "failed": 0}
        self._failed: dict[int | str, float] = {}   # asset id or pool address -> when
        self._failed_holdings: dict[int, float] = {}
        # The ledger's ALGO in accounts (microALGO), and when it was read
        # (monotonic); None until then.
        self.algo_money: int | None = None
        self._money_at = -MONEY_EVERY

    def stats(self) -> dict:
        return {**self.done, "algod": self.algod.usage.public(),
                "indexer": self.indexer.usage.public()}

    # Each client's usage today, stored as its own source in source_usage
    # (as the follower's is), so a restart doesn't hand it a fresh day's cap.
    SOURCES = (("algod", "enrich-algod"), ("indexer", "enrich-indexer"))

    async def load_usage(self) -> None:
        for attr, source in self.SOURCES:
            u = getattr(self, attr).usage
            requests, nbytes = (await self.store.usage(u.day)).get(source, (0, 0))
            u.seed(u.day, requests, nbytes)

    async def save_usage(self) -> None:
        for attr, source in self.SOURCES:
            u = getattr(self, attr).usage
            try:
                await self.store.save_usage(u.day, source, u.requests, u.bytes)
            except Exception as e:
                log.warning("enrich: saving %s usage failed: %s", source, e)

    async def run(self) -> None:
        while True:
            try:
                await self.load_usage()
                break
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("enrich: reading today's usage failed")
                await asyncio.sleep(60)
        saved = time.monotonic()
        while True:
            try:
                n = await self.step()
            except asyncio.CancelledError:
                raise
            except BudgetExhausted as e:
                log.info("enrich: paused until %s UTC: %s",
                         time.strftime("%H:%M:%S", time.gmtime(e.until)), e.reason)
                await self.save_usage()
                await asyncio.sleep(max(1.0, e.until - time.time()) + 5)
                continue
            except Exception:
                log.exception("enrich: step failed")
                n = 0
                await asyncio.sleep(60)
            if time.monotonic() - saved >= 60:
                await self.save_usage()
                saved = time.monotonic()
            if n == 0:
                await asyncio.sleep(WAIT_LIVE if self.waiting() else self.idle)

    def waiting(self) -> bool:
        """Pools wait for the follower to be live: a pool read before
        then couldn't take its reserves, and isn't read again for a day."""
        return self.follower is not None and not self.follower.live

    async def step(self) -> int:
        """ALGO's money if due, then one batch of assets, else one of
        reserve holdings, else one of pools: how many were tried."""
        now = time.time()
        await self.money()
        self._failed = {k: t for k, t in self._failed.items() if now - t < RETRY_AFTER}
        self._failed_holdings = {k: t for k, t in self._failed_holdings.items()
                                 if now - t < RETRY_AFTER}
        skip = list(self._failed)
        assets = await self.store.assets_needing_info(
            self.batch, [k for k in skip if isinstance(k, int)])
        for aid, roles_read, created_round in assets:
            await self.asset(aid, roles_read, created_round)
        if assets:
            return len(assets)
        holdings = await self.store.assets_needing_reserve(
            self.batch, STALE_AFTER, int(now), list(self._failed_holdings))
        for aid, reserve in holdings:
            await self.holding(aid, reserve)
        if holdings or self.waiting():
            return len(holdings)
        pools = await self.store.pools_needing_info(
            self.batch, STALE_AFTER, int(now), [k for k in skip if isinstance(k, str)])
        for p, token_id in pools:
            await self.pool(p, token_id)
        return len(pools)

    async def _read(self, coro):
        await asyncio.sleep(self.pace)
        return await coro

    def _fail(self, key: int | str, what: str, e: Exception) -> None:
        self.done["failed"] += 1
        self._failed[key] = time.time()
        log.warning("enrich: %s: %s", what, e)

    async def created(self, asset_id: int) -> tuple[dict, int | None, int | None]:
        """(the indexer's params, created round, its block time) of an
        asset. Raises LookupError if the indexer doesn't know it."""
        r = await self._read(self.indexer.get_json(f"/v2/assets/{asset_id}",
                                                   {"include-all": "true"}))
        asset = (r or {}).get("asset")
        if not asset:
            raise LookupError(f"the indexer has no asset {asset_id}")
        rnd = asset.get("created-at-round")
        return asset.get("params") or {}, rnd, (await self.round_ts(rnd) if rnd else None)

    async def round_ts(self, rnd: int) -> int | None:
        ts = await self.store.block_ts(rnd)
        if ts is None:
            ts = await self._read(self.algod.block_ts(rnd))
        return ts

    async def asset(self, asset_id: int, roles_read: bool, created_round: int | None) -> None:
        try:
            if roles_read and created_round is not None:
                await self.store.set_asset_info(asset_id, None, created_round,
                                                await self.round_ts(created_round))
            else:
                params, rnd, ts = await self.created(asset_id)
                roles = {k: role(params.get(k)) for k in ROLES}
                await self.store.set_asset_info(asset_id, roles, rnd, ts)
            self.done["assets"] += 1
        except BudgetExhausted:
            raise
        except Exception as e:
            self._fail(asset_id, f"asset {asset_id}", e)

    async def holding(self, asset_id: int, reserve: str) -> None:
        """What the asset's reserve address holds of it, now."""
        try:
            amount = await self._read(self.algod.asset_holding(reserve, asset_id))
            await self.store.set_reserve_amount(asset_id, amount, int(time.time()))
            self.done["holdings"] += 1
        except BudgetExhausted:
            raise
        except Exception as e:
            self.done["failed"] += 1
            self._failed_holdings[asset_id] = time.time()
            log.warning("enrich: reserve of %s: %s", asset_id, e)

    async def money(self) -> None:
        """The ledger's ALGO in accounts, if the last read is an hour old
        (a failed read waits as long)."""
        if time.monotonic() - self._money_at < MONEY_EVERY:
            return
        self._money_at = time.monotonic()
        try:
            self.algo_money = await self._read(self.algod.money()) or self.algo_money
        except BudgetExhausted:
            raise
        except Exception as e:
            self.done["failed"] += 1
            log.warning("enrich: ALGO's supply: %s", e)

    async def pool(self, p: Pool, token_id: int | None) -> None:
        now = int(time.time())
        try:
            if (p.protocol_id in (PROTOCOL_PACT, PROTOCOL_PACT_STABLE)
                    or p.protocol_id in STAMM_PROTOCOLS or p.protocol_id in PACT_V2_PROTOCOLS):
                state = await self._read(self.algod.app_global_state(p.app_id))
            else:
                state = await self._read(self.algod.local_state(p.address, p.app_id))
            info = pool_state_info(p.protocol_id, state)
            if info is None:
                # Gone (closed out, deleted): remembered as token 0, read again in a day.
                await self.store.set_pool_info(p.address, token_id or 0, None, None, None, now)
            else:
                token, supply, fee = info
                created_ts = None
                if token_id is None and token:
                    _, _, created_ts = await self.created(token)
                await self.store.set_pool_info(p.address, token, supply, fee, created_ts, now)
            reserves = pool_state_reserves(p, state)
            if reserves is not None:
                await self.reserves(p, *reserves)
            self.done["pools"] += 1
        except BudgetExhausted:
            raise
        except Exception as e:
            self._fail(p.address, f"pool {p.address}", e)

    async def reserves(self, p: Pool, reserve_a: int, reserve_b: int) -> bool:
        """Reserves just read from a pool's state, into the follower's book
        and the database, if it's live and the pool hasn't swapped in the
        last QUIET_ROUNDS rounds (its next swap sets them again, exactly).
        Whether they were taken."""
        f = self.follower
        if f is None or not f.live:
            return False
        rnd = f.round
        live = f.pools.pools.get(p.address)
        cur = live if live is not None else p
        was = (cur.reserve_a, cur.reserve_b, cur.round)
        if was[2] > rnd - QUIET_ROUNDS or was[:2] == (reserve_a, reserve_b):
            return False
        if not await self.store.set_pool_reserves(p.address, reserve_a, reserve_b, rnd):
            return False
        if live is not None and live.round <= rnd - QUIET_ROUNDS:   # no swap while we wrote
            live.reserve_a, live.reserve_b, live.round = reserve_a, reserve_b, rnd
        self.done["reserves"] += 1
        log.info("enrich: pool %s reserves %d/%d -> %d/%d (no swap since round %d)",
                 p.address, was[0], was[1], reserve_a, reserve_b, was[2])
        return True
