"""Each asset's price after a block, and what traded it in that block: the
rows candles are built from (the `ticks` table, then Timescale continuous
aggregates).

The price is the one the live page shows: the mid price of the asset's
deepest pool (adx.market.prices), not a swap's execution price, so a trade
in a thin pool can't print a spike into the candles. Volume counts every
swap in every pool, for both of its assets, as DEX trackers do.
"""

import math
from dataclasses import dataclass

from adx.decode.swap import Swap
from adx.market.prices import Prices


@dataclass(frozen=True)
class Tick:
    asset: int
    usd: float               # price after the block
    algo: float
    depth: float | None      # ALGO on the far side of its pricing pool; None for ALGO, stables
    swaps: int
    vol: float               # USD
    vol_algo: float          # the same volume in ALGO, at the block's ALGO/USD
    buy: float               # USD of it bought
    sell: float
    units: float | None = None   # whole units of it the swaps moved (bought + sold)
    lockup: float | None = None  # whole units of it in every known pool after the block


def block_ticks(swaps: list[Swap], usds: list[float | None], prices: Prices) -> list[Tick]:
    """One tick per priced asset the block's swaps touched, at the prices
    after the block (apply the swaps first). `usds`: each swap's value."""
    agg: dict[int, list] = {}
    for s, usd in zip(swaps, usds):
        for aid, amount, bought in ((s.asset_out, s.amount_out, True),
                                    (s.asset_in, s.amount_in, False)):
            a = agg.setdefault(aid, [0, 0.0, 0.0, 0.0, 0])
            a[0] += 1
            a[4] += amount
            if usd:
                a[1] += usd
                a[2 if bought else 3] += usd
    au = prices.algo_usd
    out = []
    for aid in sorted(agg):
        p = prices.price(aid)
        if p is None:
            continue
        n, vol, buy, sell, amount = agg[aid]
        unit = prices.unit(aid)
        out.append(Tick(
            asset=aid, usd=p.usd, algo=p.algo,
            depth=p.depth_algo if math.isfinite(p.depth_algo) else None,
            swaps=n, vol=vol, vol_algo=vol / au if au else 0.0, buy=buy, sell=sell,
            units=amount / unit, lockup=prices.pools.lockup(aid) / unit,
        ))
    return out
