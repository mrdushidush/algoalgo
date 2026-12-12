"""One block in, its swaps out: decoded, checked against the Pact registry,
applied to the pool book, and valued. The live follower and the backfill
both run every block through this.

A read that fails here (a Pact check) raises, so the caller retries the
round instead of storing it without the swap.
"""

from dataclasses import dataclass, field

from adx.chain.block import unpack_block
from adx.decode import swaps_in_block
from adx.decode.events import Event, events_in_block
from adx.decode.swap import PROTOCOL_PACT, PROTOCOL_PACT_STABLE, Swap
from adx.market.assets import AssetBook
from adx.market.live import swap_usd
from adx.market.pools import PactApps, PoolBook
from adx.market.prices import Prices
from adx.market.ticks import Tick, block_ticks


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


class Processor:
    def __init__(self, assets: AssetBook, pools: PoolBook, pact: PactApps, prices: Prices,
                 donation_to: frozenset[str] = frozenset()):
        self.donation_to = donation_to
        self.assets = assets
        self.pools = pools
        self.pact = pact
        self.prices = prices

    async def process(self, rnd: int, raw: bytes) -> BlockData:
        blk = unpack_block(raw)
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
            txns=len(hdr.get("txns") or []),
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
