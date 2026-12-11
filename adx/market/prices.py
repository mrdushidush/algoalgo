"""Prices from pool reserves.

ALGO/USD is the ALGO-weighted price over the constant-product pools of ALGO
with a USD stablecoin, those near the median only. Every other asset is
priced on its deepest pool: a pool's depth is the ALGO-equivalent on its
other side, but never more than that other asset's own depth. So a pool
against a token that rests on 15 ALGO counts as 15 ALGO deep however many
of that token it holds (12-10: HOG was priced off such a pool at
confidence 0.99, and 1 ALGO + 1 satoshi in two pools could put goBTC at
1e17 ALGO). The depth comes back as `depth_algo`, so a 50-ALGO pool can't
print a big market cap unnoticed.

The prices of a block are settled in one pass, deepest first, from ALGO
and the stablecoins outwards (a widest-path search): what an asset costs
doesn't depend on which asset was asked for first. The pass runs as far as
the first asked asset needs and resumes from there for the next.
"""

import heapq
import math
from dataclasses import dataclass
from typing import Callable

from adx.decode.swap import PROTOCOL_PACT_STABLE
from adx.market.assets import ALGO, USD_STABLES
from adx.market.pools import PoolBook

# Below this much ALGO a USD pool doesn't move ALGO's price.
MIN_ALGO_USD_POOL = 10_000 * 10**6
# A USD pool further than this from the ALGO-weighted median doesn't count:
# arbitrage keeps real ones within a fraction of that, so a pool out there
# is stale, broken or lying about its depth.
MAX_USD_POOL_SPREAD = 0.02


def algo_usd(quotes: list[tuple[float, float]]) -> float:
    """The ALGO-weighted mean of (price, weight) quotes near their
    ALGO-weighted median: one pool can't drag ALGO/USD unless it holds
    half the ALGO."""
    quotes = sorted(quotes)
    half, acc = sum(w for _, w in quotes) / 2, 0.0
    for median, w in quotes:
        acc += w
        if acc >= half:
            break
    near = [(p, w) for p, w in quotes if abs(p / median - 1) <= MAX_USD_POOL_SPREAD]
    return sum(p * w for p, w in near) / sum(w for _, w in near)


@dataclass(frozen=True)
class Price:
    algo: float          # in ALGO per whole unit
    usd: float
    depth_algo: float    # ALGO-equivalent on the other side of the pricing pool


class Prices:
    def __init__(self, pools: PoolBook, decimals: Callable[[int], int],
                 known: Callable[[int], bool] | None = None):
        self._pools = pools
        self._dec = decimals  # asset id -> decimals
        # Whether an asset's decimals are known (AssetBook.decimals_known).
        # One left at a guess after a failed read has no price until its
        # read is retried, so no tick or value is ever stored 10^d off.
        # None: all are.
        self._known = known
        self.algo_usd: float | None = None
        self._settled: dict[int, Price] = {}
        # The search's frontier: an asset's best (depth, ALGO price, pool
        # value) so far, and a max-heap of (-depth, asset). Built on the
        # first ask.
        self._best: dict[int, tuple[float, float, float]] = {}
        self._heap: list[tuple[float, int]] = []
        self._started = False
        self._units: dict[int, int] = {}

    def refresh(self) -> None:
        """Recompute ALGO/USD; drop cached asset prices. Call once a block."""
        quotes = []  # (price, ALGO in the pool)
        for p in self._pools.of(ALGO):
            other = p.other(ALGO)
            if other not in USD_STABLES or not p.constant_product:
                continue
            ra, ru = p.reserve(ALGO), p.reserve(other)
            if ra < MIN_ALGO_USD_POOL or ru == 0:
                continue
            quotes.append(((ru / 10**self._dec(other)) / (ra / 1e6), ra))
        if quotes:
            self.algo_usd = algo_usd(quotes)
        self._settled.clear()
        self._best.clear()
        self._heap.clear()
        self._started = False
        self._units.clear()     # decimals can be corrected (a provisional asset)

    @property
    def pools(self) -> PoolBook:
        return self._pools

    def unit(self, asset: int) -> float:
        """Base units in one whole unit of the asset."""
        return 10 ** self._dec(asset)

    _unit = unit

    def price(self, asset: int) -> Price | None:
        p = self._settled.get(asset)
        if p is not None or self.algo_usd is None:
            return p
        if not self._started:
            self._start()
        self._settle(asset)
        return self._settled.get(asset)

    def _start(self) -> None:
        self._started = True
        for a, px in ((ALGO, 1.0), *((s, 1.0 / self.algo_usd) for s in sorted(USD_STABLES))):
            self._best[a] = (math.inf, px, math.inf)
            heapq.heappush(self._heap, (-math.inf, a))

    def _settle(self, target: int) -> None:
        """Settle assets, deepest first, until `target` is (or nothing is
        left: it has no price). The deepest unsettled asset can't get any
        deeper, since a pool is never deeper than the asset it's reached
        from, so its best pool so far is its pricing pool."""
        au = self.algo_usd
        heap, best, settled = self._heap, self._best, self._settled
        pools, by_asset, unit = self._pools.pools, self._pools.by_asset, self._unit_of
        known = self._known
        while heap and target not in settled:
            _, a = heapq.heappop(heap)
            if a in settled:
                continue        # an older, shallower entry
            depth, px, _ = best.pop(a)
            settled[a] = Price(px, px * au, depth)
            per_unit = px / unit(a)                 # ALGO per base unit of a
            for addr in by_asset.get(a, ()):
                p = pools[addr]
                if p.protocol_id == PROTOCOL_PACT_STABLE:
                    continue                        # not constant product
                if p.asset_a == a:
                    x, r_a, r_x = p.asset_b, p.reserve_a, p.reserve_b
                else:
                    x, r_a, r_x = p.asset_a, p.reserve_b, p.reserve_a
                if r_a == 0 or r_x == 0 or x in settled:
                    continue
                value = r_a * per_unit              # ALGO on a's side of the pool
                d = value if value < depth else depth
                # Pools capped at the same depth: the one holding more wins,
                # so the order pools are visited in never decides a price.
                old = best.get(x)
                if old is None and known is not None and not known(x):
                    continue
                if old is None or d > old[0] or (d == old[0] and value > old[2]):
                    best[x] = (d, value * unit(x) / r_x, value)
                    heapq.heappush(heap, (-d, x))

    def _unit_of(self, asset: int) -> int:
        """Base units in one whole unit, cached for the block."""
        u = self._units.get(asset)
        if u is None:
            u = self._units[asset] = 10 ** self._dec(asset)
        return u

    def usd_value(self, asset: int, amount_base_units: int) -> float | None:
        p = self.price(asset)
        if p is None:
            return None
        return amount_base_units / self._unit(asset) * p.usd

    def value_usd(self, legs) -> float | None:
        """What a trade or transfer is worth in USD, from its (asset, base
        units) legs: by the leg whose price stands on the deepest pool
        (USDC, then ALGO, when both are there), and never more than that
        depth. A swap of 1e9 of a token priced by a 10-ALGO pool for one
        satoshi of goBTC is worth one satoshi, not $200M; two such tokens
        swapped for each other are worth at most the 10 ALGO behind them.
        ALGO and USDC legs are never capped."""
        best = None
        for asset, amount in legs:
            p = self.price(asset)
            if p is None:
                continue
            # Equal depth (only ALGO and USDC: infinite): USDC first.
            money = 2 if asset in USD_STABLES else 1 if asset == ALGO else 0
            key = (p.depth_algo, money)
            if best is None or key > best[0]:
                best = (key, asset, amount, p)
        if best is None:
            return None
        _, asset, amount, p = best
        usd = amount / self._unit(asset) * p.usd
        if math.isfinite(p.depth_algo):
            usd = min(usd, p.depth_algo * self.algo_usd)
        return usd
