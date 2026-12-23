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

A pool nobody has swapped in for `fresh_seconds` is idle: no one keeps its
price in line, so it ranks at its value × `stale_factor` and only prices
an asset no traded path reaches as widely. Depth is still its own, and an
asset reached only through idle pools is still priced. (12-09: an AETF/HAY
pool idle since the day before put AETF at 35.1 ALGO against 33.8 in
AETF's traded pools, and through AETF every fAsset 4-6% high.)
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
# A pool idle this long ranks at its value × STALE_FACTOR (see above), so
# a traded path at least a tenth as deep prices instead of it. A replay of
# 12-03..12-12 against fair fALGO/fUSDC: no tick >5% off (was 4.1%; 0.2%
# with a day), and no tick of goBTC, goETH, FOLKS, gALGO or xALGO moved.
# Six hours moved gALGO off its deep pool onto a 17× thinner one.
FRESH_SECONDS = 43_200
STALE_FACTOR = 0.1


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
                 known: Callable[[int], bool] | None = None,
                 fresh_seconds: int = FRESH_SECONDS, stale_factor: float = STALE_FACTOR):
        self._pools = pools
        self._dec = decimals  # asset id -> decimals
        # Whether an asset's decimals are known (AssetBook.decimals_known).
        # One left at a guess after a failed read has no price until its
        # read is retried, so no tick or value is ever stored 10^d off.
        # None: all are.
        self._known = known
        self._fresh_seconds = fresh_seconds
        self._stale_factor = stale_factor
        # The block time prices are for (refresh). None: no pool is idle.
        self._now: int | None = None
        self.algo_usd: float | None = None
        self._settled: dict[int, Price] = {}
        # The search's frontier: an asset's best (rank, depth, ALGO price,
        # pool value) so far, and a max-heap of (-rank, -depth, asset).
        # Rank is depth with idle pools discounted. Built on the first ask.
        self._best: dict[int, tuple[float, float, float, float]] = {}
        self._heap: list[tuple[float, float, int]] = []
        self._started = False
        self._units: dict[int, int] = {}

    def refresh(self, now: int | None = None) -> None:
        """Recompute ALGO/USD; drop cached asset prices. Call once a block,
        with its time (`now`; None keeps the last one): pools last swapped
        more than `fresh_seconds` before it are idle."""
        if now is not None:
            self._now = now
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
            self._best[a] = (math.inf, math.inf, px, math.inf)
            heapq.heappush(self._heap, (-math.inf, -math.inf, a))

    def _settle(self, target: int) -> None:
        """Settle assets, best ranked first, until `target` is (or nothing
        is left: it has no price). The best ranked unsettled asset can't
        rank any better, since a pool never ranks above the asset it's
        reached from, so its best pool so far is its pricing pool."""
        au = self.algo_usd
        heap, best, settled = self._heap, self._best, self._settled
        pools, by_asset, unit = self._pools.pools, self._pools.by_asset, self._unit_of
        known = self._known
        # Pools last swapped before `since` are idle.
        since = None if self._now is None else self._now - self._fresh_seconds
        stale = self._stale_factor
        while heap and target not in settled:
            *_, a = heapq.heappop(heap)
            if a in settled:
                continue        # an older, lower ranked entry
            rank, depth, px, _ = best.pop(a)
            # A dollar is a dollar, not 0.9999999999999999 from the division.
            settled[a] = Price(px, 1.0 if a in USD_STABLES else px * au, depth)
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
                v = value if since is None or p.swap_ts >= since else value * stale
                r = v if v < rank else rank
                # Equal rank and depth: the pool holding more wins, so the
                # order pools are visited in never decides a price.
                old = best.get(x)
                if old is None and known is not None and not known(x):
                    continue
                if old is None or (r, d, value) > (old[0], old[1], old[3]):
                    best[x] = (r, d, value * unit(x) / r_x, value)
                    heapq.heappush(heap, (-r, -d, x))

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
