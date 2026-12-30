"""One block in, its swaps out: decoded, checked against the Pact, Pact v2
and STAMM registries, applied to the pool book, and valued. The live
follower and the backfill both run every block through this.

A read that fails here (a Pact, Pact v2 or STAMM check) raises, so the
caller retries the round instead of storing it without the swap.
"""

import logging
from dataclasses import dataclass, field

from adx.chain.block import unpack_block
from adx.decode import swaps_in_block
from adx.decode.events import Event, events_in_block
from adx.decode.swap import (MAX_UNITS, PACT_V2_PROTOCOLS, PROTOCOL_PACT, PROTOCOL_PACT_STABLE,
                             STAMM_PROTOCOLS, Swap)
from adx.market.assets import AssetBook
from adx.market.live import swap_usd
from adx.market.pact_v2 import PactV2Apps
from adx.market.pools import PactApps, PoolBook, StammApps
from adx.market.prices import Prices
from adx.market.ticks import Tick, block_ticks

log = logging.getLogger(__name__)


@dataclass
class BlockData:
    round: int
    ts: int
    txns: int                  # top-level txns
    tc: int                    # the chain's txn counter after the block
    swaps: list[Swap]
    usd: list[float | None]    # each swap's value, at the prices after the block
    algo_usd: float | None
    events: list[Event] = field(default_factory=list)  # adx.decode.events
    ticks: list[Tick] = field(default_factory=list)    # prices after the block, for candles

    @property
    def pools(self) -> set[str]:
        return {s.pool for s in self.swaps}


def pact_order(s: Swap, pool: tuple[int, int] | None) -> bool:
    """Whether a Pact swap's call named its pool's assets. Named the other
    way round, its reserves are keyed back to Pact's order ("A" is always
    the primary asset)."""
    if pool is None or set(s.order) != set(pool):
        return False
    if s.order != pool:
        flip = {pool[0]: pool[1], pool[1]: pool[0]}
        s.reserves = {flip[a]: r for a, r in s.reserves.items()}
        s.order = pool
    return True


def storable(s: Swap) -> bool:
    """Whether the database can hold the swap's amounts. Reserves it can't
    hold become 0, a pool that prices nothing: one swap in a pool someone
    made for it must not stop the follower."""
    if not all(0 <= n <= MAX_UNITS for n in (s.amount_in, s.amount_out, s.fee)):
        log.warning("round %d: swap %d left out: %d in, %d out, fee %d", s.round, s.offset,
                    s.amount_in, s.amount_out, s.fee)
        return False
    if not all(0 <= n <= MAX_UNITS for n in s.reserves.values()):
        log.warning("round %d: pool %s's reserves are out of range: taken as 0", s.round, s.pool)
        s.reserves = dict.fromkeys(s.reserves, 0)
    return True


class Processor:
    def __init__(self, assets: AssetBook, pools: PoolBook, pact: PactApps, prices: Prices,
                 donation_to: frozenset[str] = frozenset(), stamm: StammApps | None = None,
                 pact_v2: PactV2Apps | None = None):
        self.donation_to = donation_to
        self.assets = assets
        self.pools = pools
        self.pact = pact
        # None: STAMM candidates are dropped (nothing to check them against),
        # and Pact v2 swaps (no pool to give them reserves).
        self.stamm = stamm
        self.pact_v2 = pact_v2
        self.prices = prices

    async def process(self, rnd: int, raw: bytes) -> BlockData:
        return await self.process_block(rnd, unpack_block(raw))

    async def process_block(self, rnd: int, blk: dict, txns: int | None = None) -> BlockData:
        """A decoded block. `txns`: its top-level txn count, when its payset
        isn't the whole block (one rebuilt from the indexer: 0, not known)."""
        hdr = blk.get("block", {})
        swaps = []
        for s in swaps_in_block(blk):
            if s.protocol_id == PROTOCOL_PACT:
                kind = await self.pact.kind(s.app_id)
                if kind is None:
                    continue  # some other app that takes a "SWAP" arg
                if not pact_order(s, self.pact.assets(s.app_id)):
                    continue
                if kind == PactApps.STABLE:
                    s.protocol_id = PROTOCOL_PACT_STABLE
            elif s.protocol_id in STAMM_PROTOCOLS:
                if self.stamm is None:
                    continue
                kind = await self.stamm.kind(s.app_id)
                if kind is None or self.stamm.assets(s.app_id) != s.order:
                    continue  # another app, or a call naming another pair
                s.protocol_id = kind
            elif s.protocol_id in PACT_V2_PROTOCOLS:
                if self.pact_v2 is None or not await self.pact_v2.accept(s):
                    continue
            if storable(s):
                swaps.append(s)
        events = events_in_block(blk, {s.group for s in swaps if s.group},
                                 donation_to=self.donation_to)
        # A donation's asset needs its decimals too (an ASA no pool has).
        await self.assets.ensure({a for s in swaps for a in (s.asset_in, s.asset_out)}
                                 | {e.asset for e in events if e.kind == "donation"})
        self.apply(swaps)
        usd = [swap_usd(self.prices, s) for s in swaps]
        return BlockData(
            round=rnd,
            ts=hdr.get("ts", 0),
            txns=len(hdr.get("txns") or []) if txns is None else txns,
            tc=hdr.get("tc", 0),
            swaps=swaps,
            usd=usd,
            algo_usd=self.prices.algo_usd,
            events=events,
            ticks=block_ticks(swaps, usd, self.prices),
        )

    def apply(self, swaps: list[Swap]) -> None:
        """A block's swaps onto the pool book, then prices as they close.
        A block without swaps (most of them) moves no pool, so the prices
        settled for the last block stand (adx.market.prices settles every
        asset it's asked for, ~7 ms a block at full core; the restart's
        hour replay runs this ~1,300 times at 0.2 core). Reserves the
        enricher corrects in between are priced from the next swap on."""
        if not swaps:
            return
        for s in swaps:
            self.pools.update(s)
        self.prices.refresh(max(s.timestamp for s in swaps))
