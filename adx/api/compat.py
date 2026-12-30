"""A drop-in for Vestige's public API (v4.0.0, closing 2026-12-31): the same
paths, query parameters, defaults and field names, under ADX_COMPAT_PREFIX
(default /api). Moving an app over is changing its base URL. The spec we
follow is docs/vestige-openapi-v4.json; tests/test_compat.py holds our
parameters and responses to it. docs/compat.md is the integrators' page.

Served: ping, networks, protocols, assets (metadata, list, search, price,
candles, history), pools, swaps. The rest of v4 (vaults, balances, notes,
marks, wallets, the swap aggregator, usage, protocol volumes, composition)
answers 501.

Like Vestige, prices default to ALGO (`denominating_asset_id=0`); any
priced asset can denominate. USDC is taken as $1. Where we differ:

- a price is the mid of the asset's deepest pool after a block, not the
  last trade's execution price (Vestige's include the 0.3% fee);
- confidence = d / (d + 1000), d = the ALGO-equivalent on the far side of
  the pool that sets the price (1 for ALGO and USDC);
- history starts 2026-06-09 14:12 UTC; venues are Tinyman 1.1 and 2 and
  Pact (constant product, StableSwap);
- rank orders by TVL; circulating supply is the total less what the
  reserve holds, market cap that x price, 0 past 1000x the asset's TVL
  or until the reserve is read (Row.capped); FDV is price x total supply
  as Vestige's; labels are empty, views 0;
- /swaps lists pool swaps (type 0) only, both legs valued at the swap's
  value; a pool's id is derived from its address.
"""

import asyncio
import json
import math
import time
from collections.abc import Callable
from dataclasses import dataclass, field

from algosdk import encoding
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response

from adx.api.gate import TTLCache
from adx.db.store import CANDLES, Busy
from adx.decode.swap import (PROTOCOL_PACT, PROTOCOL_PACT_CL, PROTOCOL_PACT_STABLE,
                             PROTOCOL_PACT_WEIGHTED, PROTOCOL_STAMM_V1, PROTOCOL_STAMM_V2,
                             PROTOCOL_TINYMAN_V1_1, PROTOCOL_TINYMAN_V2)
from adx.market.assets import ALGO, USD_STABLES, USDC, clean_text, safe_logo
from adx.market.pools import Pool

NETWORK = 0
MAX_CANDLES = 5000           # Vestige answers 406 "Too many candles" past it
MAX_BASE_ROWS = 20_000       # stored candles one request may roll up
MAX_IDS = 500                # asset ids in one asset_ids list
MAX_TS = 4_102_444_800       # 2100-01-01
CONFIDENCE_HALF = 1000.0     # ALGO of depth at which confidence is 0.5
# A market cap (or FDV) past this many times the asset's TVL isn't served:
# a reserve-less token minted to a contract, a bridge's 2^64 ceiling. Real
# ones sit at 5-100x (USDC ~100, xALGO ~80, goBTC ~6 on 2026-12-13).
VALUE_PER_TVL = 1000.0
ALGO_TOTAL = 10_000_000_000  # ALGO's fixed supply, whole units
TABLE_TTL = 60.0             # seconds the asset table is reused
POOL_EXTRAS_TTL = 300.0
ALGO_CREATED = 1560211200    # 2019-06-11, mainnet's genesis (as Vestige has it)

# id: (name, version, url), as Vestige lists them (STAMM and Pact's second
# generation, which Vestige never listed, after its last id).
PROTOCOLS = {
    PROTOCOL_TINYMAN_V1_1: ("Tinyman", "1.1", "https://tinyman.org"),
    PROTOCOL_TINYMAN_V2: ("Tinyman", "2.0", "https://tinyman.org"),
    PROTOCOL_PACT: ("Pact", "1.0", "https://pact.fi"),
    PROTOCOL_PACT_STABLE: ("Pact StableSwap", "1.0", "https://pact.fi"),
    PROTOCOL_STAMM_V1: ("LiquiHog STAMM", "1.0", "https://app.liquihog.com"),
    PROTOCOL_STAMM_V2: ("LiquiHog STAMM", "2.0", "https://app.liquihog.com"),
    PROTOCOL_PACT_WEIGHTED: ("Pact Weighted", "2.0", "https://pact.fi"),
    PROTOCOL_PACT_CL: ("Pact Concentrated", "2.0", "https://pact.fi"),
}
# A pool's fee until its own state was read (adx.market.enrich). STAMM:
# its 0.1% tier, the one most of its liquidity sits in. Pact v2: the fee
# most of its pools take (weighted 0.36%, concentrated 0.3%).
DEFAULT_FEE_PPM = {PROTOCOL_TINYMAN_V1_1: 3000, PROTOCOL_TINYMAN_V2: 3000,
                   PROTOCOL_PACT: 3000, PROTOCOL_PACT_STABLE: 1500,
                   PROTOCOL_STAMM_V1: 1000, PROTOCOL_STAMM_V2: 1000,
                   PROTOCOL_PACT_WEIGHTED: 3600, PROTOCOL_PACT_CL: 3000}

# v4 paths we don't serve, with their methods.
NOT_OFFERED = (
    ("GET", "/protocols/volume"), ("GET", "/assets/{asset_id}/composition"),
    ("GET", "/vaults"), ("GET", "/balances"), ("GET", "/notes"), ("GET", "/notes/first"),
    ("GET", "/notes/count"), ("GET", "/marks"), ("GET", "/wallets/{address}/value"),
    ("GET", "/wallets/{address}/pnl"), ("GET", "/swap/v4"), ("GET", "/swap/v4/fee"),
    ("POST", "/swap/v4/transactions"), ("GET", "/swap/v4/history"), ("GET", "/usage"),
)

ASSET_ORDER = ("rank", "id", "decimals", "created_at", "name", "ticker", "confidence",
               "price", "price1h", "price1d", "price7d", "volume1h", "volume1d", "volume7d",
               "swaps1h", "swaps1d", "swaps7d", "views1h", "views1d", "total_lockup",
               "total_supply", "circulating_supply", "burn_supply", "burn_lockup",
               "vault_supply", "vault_lockup", "market_cap", "fully_diluted_market_cap", "tvl")
POOL_ORDER = ("id", "protocol_id", "created_at", "updated_at", "address", "application_id",
              "fee", "token_id", "token_supply", "asset_1_id", "asset_1_supply", "asset_2_id",
              "asset_2_supply")


def _json(obj, status: int = 200) -> Response:
    return Response(json.dumps(obj, separators=(",", ":")), status_code=status,
                    media_type="application/json")


def confidence(depth: float | None) -> float:
    """How far a price can be trusted, 0..1, from the depth (ALGO) of the
    pool that sets it: half at 1,000 ALGO. None or infinite: ALGO, USDC."""
    if depth is None or not math.isfinite(depth):
        return 1.0
    return depth / (depth + CONFIDENCE_HALF) if depth > 0 else 0.0


def parse_ids(s: str) -> list[int]:
    """"1,2, 3" -> [1, 2, 3]; anything else is Vestige's 400."""
    try:
        ids = [int(x) for x in s.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(400, "Invalid asset list") from None
    if not ids or len(ids) > MAX_IDS or any(not 0 <= i < 2**64 for i in ids):
        raise HTTPException(400, "Invalid asset list")
    return list(dict.fromkeys(ids))


def parse_labels(s: str | None) -> list[int]:
    if not s:
        return []
    try:
        return [int(x) for x in s.split(",") if x.strip()]
    except ValueError:
        raise HTTPException(400, "Invalid label list") from None


def pool_id(address: str) -> int:
    """A pool's id: the first 6 bytes of its address's public key. Stable,
    unique in practice, and below 2^53 (safe in JavaScript)."""
    try:
        return int.from_bytes(encoding.decode_address(address)[:6], "big")
    except Exception:
        return int.from_bytes(address.encode()[:6], "big")


def units(amount, decimals: int) -> float:
    return int(amount) / 10**decimals


# -- the asset table ---------------------------------------------------------

@dataclass
class Row:
    """One asset, in ALGO and USD; served in any denomination."""
    id: int
    decimals: int
    name: str | None
    ticker: str | None
    image: str
    created_at: int
    algo: float | None            # price now, in ALGO (None: unpriced)
    usd: float | None
    conf: float
    then: dict[str, tuple[float, float]] = field(default_factory=dict)  # 1h/1d/7d: (usd, algo)
    swaps: dict[str, int] = field(default_factory=dict)
    vol_usd: dict[str, float] = field(default_factory=dict)
    vol_algo: dict[str, float] = field(default_factory=dict)
    lockup: float = 0.0           # whole units in every known pool
    tvl_algo: float = 0.0         # its pools' value, both sides, in ALGO
    supply: float = 0.0           # whole units
    circulating: float | None = None   # whole units outside its reserve; None: unknown
    rank: int = 0

    def capped(self, units: float | None) -> float | None:
        """`units` of it in ALGO at its price now, if that's at most
        VALUE_PER_TVL times its pools' value (beyond, the units are a
        minting ceiling or sit in a contract: no one could sell them at
        that price). ALGO: always. None: unknown, or past the cap."""
        if units is None or self.algo is None:
            return None
        value = units * self.algo
        if self.id != ALGO and value > VALUE_PER_TVL * self.tvl_algo:
            return None
        return value

    def market_cap_algo(self) -> float | None:
        return self.capped(self.circulating)

    def fdv_algo(self) -> float | None:
        return self.capped(self.supply)


class Denom:
    """The denominating asset: prices and values in it, now and then."""

    def __init__(self, asset: int, table: dict[int, Row]):
        self.asset = asset
        self.usd = asset == USDC
        row = table.get(asset)
        self.algo = row.algo if row is not None and row.algo else None    # its price in ALGO
        self.row = row

    def price(self, algo: float | None, usd: float | None) -> float:
        if algo is None:
            return 0.0
        if self.usd:
            return usd or 0.0
        return algo / self.algo if self.algo else 0.0

    def then(self, r: Row, key: str) -> float:
        usd, algo = r.then.get(key, (r.usd, r.algo))
        if self.usd:
            return usd or 0.0
        if algo is None or not self.algo:
            return 0.0
        d_algo = (self.row.then.get(key, (None, self.algo))[1] or self.algo)
        return algo / d_algo

    def value(self, algo_value: float, usd_value: float) -> float:
        """A sum kept in both (volumes: each swap valued when it happened)."""
        if self.usd:
            return usd_value
        return self.from_algo(algo_value)

    def from_algo(self, algo_value: float) -> float:
        """A value now (TVL), from ALGO at the current rate."""
        return algo_value / self.algo if self.algo else 0.0


def pool_value_algo(p: Pool, prices) -> float:
    """A pool's value in ALGO, in a way its own prices can't inflate: with
    ALGO or USDC on a side, twice that side; else twice its smaller side,
    at most twice the depth behind either asset's price (a token priced at
    1 ALGO by a 1-ALGO pool, with 10^12 of it in another pool, adds 2 ALGO,
    not 10^12). Unpriced: 0. A StableSwap pool keeps no equal value on its
    sides: both are added, each at most the depth behind its price."""
    if not p.constant_product:
        total = 0.0
        for a in (p.asset_a, p.asset_b):
            pr = prices.price(a)
            if pr is not None:
                total += min(p.reserve(a) / prices.unit(a) * pr.algo, pr.depth_algo)
        return total
    for base in (p.asset_b, p.asset_a):
        if base in USD_STABLES or base == ALGO:
            pr = prices.price(base)
            return 0.0 if pr is None else 2 * p.reserve(base) / prices.unit(base) * pr.algo
    pa, pb = prices.price(p.asset_a), prices.price(p.asset_b)
    if pa is None or pb is None:
        return 0.0
    a = p.reserve_a / prices.unit(p.asset_a) * pa.algo
    b = p.reserve_b / prices.unit(p.asset_b) * pb.algo
    return 2 * min(a, b, pa.depth_algo, pb.depth_algo)


class Compat:
    """What the compatible endpoints share: the asset table (rebuilt at
    most once a TABLE_TTL), pool extras, and a response cache."""

    def __init__(self):
        self.table: dict[int, Row] = {}
        self.protocol_tvl: dict[int, float] = {}
        self.built = 0.0
        self.lock = asyncio.Lock()
        self.pool_extras: dict[str, dict] = {}
        self.pool_extras_at = 0.0
        self.cache = TTLCache(5.0, 4096, max_bytes=32 << 20)
        self.builds = 0
        # The ledger's ALGO in accounts (adx.market.enrich), set by the app.
        self.algo_money: Callable[[], int | None] = lambda: None

    async def assets(self, ing) -> dict[int, Row]:
        if time.monotonic() - self.built < TABLE_TTL and self.table:
            return self.table
        async with self.lock:
            if time.monotonic() - self.built >= TABLE_TTL or not self.table:
                try:
                    self.table, self.protocol_tvl = await build_table(ing, self.algo_money())
                    self.built = time.monotonic()
                    self.builds += 1
                except Busy:
                    if not self.table:
                        raise
        return self.table

    async def pools(self, ing) -> dict[str, dict]:
        if ing.store is not None and time.monotonic() - self.pool_extras_at >= POOL_EXTRAS_TTL:
            try:
                self.pool_extras = await ing.store.pool_extras()
                self.pool_extras_at = time.monotonic()
            except Busy:
                pass
        return self.pool_extras


def circulating(aid: int, total: int, ex: dict, algo_money: int | None) -> int | None:
    """Base units outside the asset's reserve: the total less what the
    reserve holds, all of it with no reserve set. ALGO: the ledger's money
    in accounts. None until its roles (and reserve) were read."""
    if aid == ALGO:
        return algo_money or None
    if not ex.get("roles_read"):
        return None
    if ex.get("reserve") is None:
        return total
    held = ex.get("reserve_amount")
    return None if held is None else max(0, total - held)


async def build_table(ing, algo_money: int | None = None
                      ) -> tuple[dict[int, Row], dict[int, float]]:
    """Every asset in a known pool, ranked by TVL; `algo_money` is the
    ledger's ALGO in accounts (microALGO, adx.market.enrich), if read."""
    now = int(time.time())
    stats, extras = {}, {}
    if ing.store is not None:
        stats = await ing.store.window_stats(now)
        extras = await ing.store.asset_extras()
    prices, pools = ing.prices, ing.pools
    tvl: dict[int, float] = {}
    protocol_tvl: dict[int, float] = {}
    for p in pools.pools.values():
        v = pool_value_algo(p, prices)
        for a in (p.asset_a, p.asset_b):
            tvl[a] = tvl.get(a, 0.0) + v
        protocol_tvl[p.protocol_id] = protocol_tvl.get(p.protocol_id, 0.0) + v
    rows: dict[int, Row] = {}
    for aid in list(pools.by_asset):
        a = ing.assets.get(aid)
        if a is None:
            continue
        pr = prices.price(aid)
        ex = extras.get(aid, {})
        st = stats.get(aid, {})
        unit = 10**a.decimals
        total = ALGO_TOTAL * unit if aid == ALGO else ex["total"] if "total" in ex else a.total
        circ = circulating(aid, total, ex, algo_money)
        rows[aid] = Row(
            id=aid, decimals=a.decimals,
            name=clean_text(a.name, 64) or None, ticker=clean_text(a.ticker, 16) or None,
            image=safe_logo(a.logo) or "",
            created_at=ALGO_CREATED if aid == ALGO else (ex.get("created_ts") or 0),
            algo=pr.algo if pr else None, usd=pr.usd if pr else None,
            conf=confidence(pr.depth_algo) if pr else 0.0,
            then={k: st[f"p{k}"] for k in ("1h", "1d", "7d") if f"p{k}" in st},
            swaps={k: st.get(f"n{k}", 0) for k in ("1h", "1d", "7d")},
            vol_usd={k: st.get(f"v{k}", 0.0) for k in ("1h", "1d", "7d")},
            vol_algo={k: st.get(f"va{k}", 0.0) for k in ("1h", "1d", "7d")},
            lockup=pools.lockup(aid) / unit,
            tvl_algo=tvl.get(aid, 0.0),
            supply=total / unit,
            circulating=None if circ is None else circ / unit,
        )
    for i, r in enumerate(sorted(rows.values(), key=lambda r: (-r.tvl_algo, r.id)), 1):
        r.rank = i
    return rows, protocol_tvl


def asset_detail(r: Row, d: Denom) -> dict:
    price = d.price(r.algo, r.usd)
    fdv = price * r.supply
    # Circulating supply nets out what the reserve holds (total supply in
    # its place made USDC 1.9e14 ALGO and put 2^64-supply bridged tokens at
    # the top of order_by=market_cap; Vestige: 2.4e9). The market cap is
    # capped by TVL (Row.capped). The spec types both as numbers, so
    # unknown is 0 rather than null.
    circulating = r.circulating or 0.0
    cap_algo = r.market_cap_algo()
    cap = d.from_algo(cap_algo) if cap_algo is not None else 0.0
    return {
        "rank": r.rank, "network_id": NETWORK, "id": r.id, "decimals": r.decimals,
        "created_at": r.created_at, "name": r.name, "ticker": r.ticker,
        "confidence": r.conf, "price": price,
        "price1h": d.then(r, "1h"), "price1d": d.then(r, "1d"), "price7d": d.then(r, "7d"),
        "volume1h": d.value(r.vol_algo["1h"], r.vol_usd["1h"]),
        "volume1d": d.value(r.vol_algo["1d"], r.vol_usd["1d"]),
        "volume7d": d.value(r.vol_algo["7d"], r.vol_usd["7d"]),
        "swaps1h": r.swaps["1h"], "swaps1d": r.swaps["1d"], "swaps7d": r.swaps["7d"],
        "views1h": 0, "views1d": 0,
        "total_lockup": r.lockup, "total_supply": r.supply, "circulating_supply": circulating,
        "burn_supply": 0.0, "burn_lockup": 0.0, "vault_supply": 0.0, "vault_lockup": 0.0,
        "market_cap": cap, "fully_diluted_market_cap": fdv,
        "tvl": d.from_algo(r.tvl_algo),
        "labels": [], "image": r.image,
    }


# -- the page's table (/v1/assets/table and /v1/assets/sparks) ---------------

WINDOWS = ("1h", "1d", "7d")
SPARK_STEP = 4 * 3600        # a week's line: a close every 4 hours,
SPARK_POINTS = 42            # the last one the price now


def _sig(x: float | None, digits: int = 6) -> float | None:
    return None if x is None or not math.isfinite(x) else float(f"{x:.{digits}g}")


def table_view(rows: dict[int, Row], algo_usd: float | None, assets, now: int) -> dict:
    """Every asset of the table, ranked by TVL, in USD: its price now and
    its closes an hour, a day and a week ago (`then`), volume and swaps
    over those, TVL, market cap and FDV (None: unknown or past their cap,
    Row.capped), circulating and total supply (whole units), when it was
    created (unix s; None: not read yet), and the price's confidence; with
    each asset's metadata."""
    def usd(algo_value: float | None) -> float | None:
        return None if algo_value is None or not algo_usd else _sig(algo_value * algo_usd)

    out = []
    for r in sorted(rows.values(), key=lambda r: r.rank):
        out.append({
            "id": r.id, "rank": r.rank, "p": _sig(r.usd), "pa": _sig(r.algo),
            "conf": round(r.conf, 3),
            "then": [_sig(r.then[k][0]) if k in r.then else None for k in WINDOWS],
            "v": [round(r.vol_usd[k], 2) for k in WINDOWS],
            "n": [r.swaps[k] for k in WINDOWS],
            "tvl": usd(r.tvl_algo), "mc": usd(r.market_cap_algo()), "fdv": usd(r.fdv_algo()),
            "circ": _sig(r.circulating), "supply": _sig(r.supply),
            "created": r.created_at or None,
        })
    meta = {r.id: m.public() for r in rows.values() if (m := assets.get(r.id)) is not None}
    return {"ts": now, "algo_usd": _sig(algo_usd), "assets": out, "meta": meta}


def spark_grid(now: int) -> int:
    """The start of the week's first 4-hour bucket: the last of the
    SPARK_POINTS buckets is the one in progress."""
    return now - now % SPARK_STEP - (SPARK_POINTS - 1) * SPARK_STEP


def spark_view(points: dict[int, list[tuple[int, float]]], rows: dict[int, Row],
               now: int) -> dict:
    """A week's line per asset that traded in it: its USD close at the end
    of each 4-hour bucket from spark_grid(now) on (Store.sparks), carried
    over buckets with no trade, from its close a week ago before its first
    one; the last point is its price now. 4 significant digits."""
    start = spark_grid(now)
    out = {}
    for aid, pts in points.items():
        r = rows.get(aid)
        if r is None or r.usd is None or not pts:
            continue
        last = r.then["7d"][0] if "7d" in r.then else None
        vals: list[float | None] = []
        i = 0
        for k in range(SPARK_POINTS):
            t = start + k * SPARK_STEP
            while i < len(pts) and pts[i][0] <= t:
                last = pts[i][1]
                i += 1
            vals.append(_sig(last, 4))
        vals[-1] = _sig(r.usd, 4)
        out[aid] = vals
    return {"ts": now, "start": start, "step": SPARK_STEP, "sparks": out}


def _sort(rows: list[dict], key: str, desc: bool) -> list[dict]:
    present = [r for r in rows if r.get(key) is not None]
    missing = [r for r in rows if r.get(key) is None]
    present.sort(key=lambda r: (r[key], r["id"]), reverse=desc)
    return present + missing


def page(rows: list[dict], limit: int, offset: int, order_by: str, order_dir: str) -> dict:
    return {"count": len(rows), "results": rows[offset:offset + limit], "extra": None,
            "limit": limit, "offset": offset, "order_by": order_by, "order_dir": order_dir}


# -- candles -----------------------------------------------------------------

@dataclass
class Bar:
    t: int
    o: tuple[float, float]        # (usd, algo)
    h: tuple[float, float]
    l: tuple[float, float]
    c: tuple[float, float]
    swaps: int = 0
    vol: float = 0.0              # USD
    vol_algo: float = 0.0
    units: float = 0.0
    depth: float | None = None
    lockup: float | None = None


def base_interval(interval: int) -> int:
    """The coarsest stored interval that divides `interval`."""
    for base in sorted(CANDLES, reverse=True):
        if interval % base == 0:
            return base
    raise HTTPException(400, "interval must be a multiple of 60 seconds")


def roll(rows: list[dict], interval: int, first: int, end: int) -> list[Bar]:
    """Stored candles (oldest first, maybe one before `first`) rolled up
    into `interval` buckets from `first` up to `end`, every bucket from the
    first price on: one with no trades is flat at the last close. Each
    opens at the close before it, so its high and low include that."""
    prev: Bar | None = None
    i = 0
    while i < len(rows) and rows[i]["t"] < first:
        r = rows[i]
        c = (r["close"], r["close_algo"])
        prev = Bar(r["t"], c, c, c, c, depth=r["depth"], lockup=r["lockup"])
        i += 1
    out = []
    for t in range(first, end, interval):
        group = []
        while i < len(rows) and rows[i]["t"] < t + interval:
            group.append(rows[i])
            i += 1
        if not group:
            if prev is None:
                continue
            c = prev.c
            prev = Bar(t, c, c, c, c, depth=prev.depth, lockup=prev.lockup)
            out.append(prev)
            continue
        o = prev.c if prev is not None else (group[0]["open"], group[0]["open_algo"])
        lockup = next((g["lockup"] for g in reversed(group) if g["lockup"] is not None),
                      prev.lockup if prev is not None else None)
        prev = Bar(
            t, o,
            (max(o[0], *(g["high"] for g in group)), max(o[1], *(g["high_algo"] for g in group))),
            (min(o[0], *(g["low"] for g in group)), min(o[1], *(g["low_algo"] for g in group))),
            (group[-1]["close"], group[-1]["close_algo"]),
            swaps=sum(g["swaps"] for g in group),
            vol=sum(g["vol"] or 0.0 for g in group),
            vol_algo=sum(g["vol_algo"] or 0.0 for g in group),
            units=sum(g["units"] or 0.0 for g in group),
            depth=group[-1]["depth"], lockup=lockup,
        )
        out.append(prev)
    return out


def in_denom(bars: list[Bar], denom: int, dbars: list[Bar] | None):
    """Each bar's (o, h, l, c, volume value, Bar) in the denominating
    asset: USD columns for USDC, ALGO columns for ALGO, else the ALGO
    columns over the denominating asset's close in that bucket (a bucket
    it has no price for is left out)."""
    if denom == USDC:
        return [(b.o[0], b.h[0], b.l[0], b.c[0], b.vol, b) for b in bars]
    if denom == ALGO:
        return [(b.o[1], b.h[1], b.l[1], b.c[1], b.vol_algo, b) for b in bars]
    by_t = {d.t: d.c[1] for d in dbars or ()}
    out = []
    for b in bars:
        k = by_t.get(b.t)
        if k:
            out.append((b.o[1] / k, b.h[1] / k, b.l[1] / k, b.c[1] / k, b.vol_algo / k, b))
    return out


# -- the router --------------------------------------------------------------

def compat_router(state: Compat | None = None) -> APIRouter:
    router = APIRouter()
    state = state or Compat()
    router.compat = state   # for /health and the tests

    # First, so a fixed path (/protocols/volume) isn't taken for a
    # parameter (/protocols/{protocol_id}).
    for method, path in NOT_OFFERED:
        router.add_api_route(path, not_offered, methods=[method], include_in_schema=False)

    def ingest(request: Request):
        return request.app.state.ingest

    def need_store(ing) -> None:
        if ing.store is None:
            raise HTTPException(503, "this needs the database")

    def busy() -> HTTPException:
        return HTTPException(503, "busy: try again shortly", {"Retry-After": "5"})

    async def table(ing) -> dict[int, Row]:
        try:
            return await state.assets(ing)
        except Busy:
            raise busy() from None

    async def cached(request: Request, make) -> Response:
        """make()'s response, or the same answer given in the last few
        seconds to the same path and parameters (kept as bytes: each request
        gets a Response of its own). Only the parameters the path takes
        count, in any order: a made-up one (?x=1, ?x=2...) would otherwise
        have every request worked out anew."""
        given = request.query_params
        names = sorted(p.alias for p in request.scope["route"].dependant.query_params)
        key = (request.url.path, tuple((n, given[n]) for n in names if n in given))
        hit = state.cache.get(key)
        if hit is None:
            try:
                out = await make()
            except Busy:
                raise busy() from None
            hit = (out.body, out.status_code)
            state.cache.put(key, hit)
        return Response(hit[0], status_code=hit[1], media_type="application/json")

    @router.get("/ping")
    async def ping():
        return {"message": "pong"}

    def network(ing) -> dict:
        # A stopped follower's tip stops too: blocks_behind counts from the
        # last block's age then (Ingest.status), so a client sees the stop.
        lag = ing.status()["lag"]
        return {"id": NETWORK, "name": "Algorand", "stage": "Mainnet", "block": ing.round,
                "network_block": ing.round + lag, "blocks_behind": lag,
                "cache_updated_at": int(time.time()), "cache_seconds": 0}

    @router.get("/networks")
    async def networks(request: Request):
        return [network(ingest(request))]

    @router.get("/networks/{network_id}")
    async def network_by_id(request: Request, network_id: int):
        if network_id != NETWORK:
            raise HTTPException(404, "Network not found")
        return network(ingest(request))

    async def protocol_rows(request: Request, network_id: int) -> list[dict]:
        ing = ingest(request)
        if network_id != NETWORK:
            return []
        await table(ing)
        return [{"id": pid, "active": True, "name": name, "type": 0, "version": version,
                 "url": url, "tvl": state.protocol_tvl.get(pid, 0.0)}
                for pid, (name, version, url) in PROTOCOLS.items()]

    @router.get("/protocols")
    async def protocols(request: Request, network_id: int = 0):
        return await cached(request, lambda: _protocols(request, network_id))

    async def _protocols(request, network_id):
        return _json(await protocol_rows(request, network_id))

    @router.get("/protocols/{protocol_id}")
    async def protocol_by_id(request: Request, protocol_id: int, network_id: int = 0):
        for p in await protocol_rows(request, network_id):
            if p["id"] == protocol_id:
                return p
        raise HTTPException(404, "Protocol not found")

    @router.get("/assets")
    async def assets(request: Request, asset_ids: str, network_id: int = 0):
        ids = parse_ids(asset_ids)
        ing = ingest(request)
        need_store(ing)

        async def make():
            if network_id != NETWORK:
                return _json([])
            extras = await ing.store.asset_extras([i for i in ids if i != ALGO])
            out = []
            for i in ids:
                a = ing.assets.get(i)
                if i == ALGO:
                    out.append({"network_id": NETWORK, "id": ALGO, "created_at": ALGO_CREATED,
                                "updated_at": ALGO_CREATED, "name": "Algorand", "ticker": "ALGO",
                                "decimals": 6, "creator": "", "manager": None, "reserve": None,
                                "clawback": None, "freeze": None, "url": None,
                                "total_supply": 10_000_000_000 * 10**6})
                    continue
                ex = extras.get(i)
                # Roles not read yet would read as "none": such an asset waits.
                if a is None or ex is None or not ex["roles_read"]:
                    continue
                created = ex["created_ts"] or 0
                out.append({"network_id": NETWORK, "id": i, "created_at": created,
                            "updated_at": max(created, ex["updated"] or 0),
                            "name": clean_text(a.name, 64) or None,
                            "ticker": clean_text(a.ticker, 16) or None,
                            "decimals": a.decimals, "creator": ex["creator"] or "",
                            "manager": ex["manager"], "reserve": ex["reserve"],
                            "clawback": ex["clawback"], "freeze": ex["freeze"],
                            "url": ex["url"] or None, "total_supply": ex["total"]})
            return _json(out)

        return await cached(request, make)

    async def detail_rows(ing, denom: int | None) -> list[dict]:
        rows = await table(ing)
        d = Denom(ALGO if denom is None else denom, rows)
        return [asset_detail(r, d) for r in rows.values()]

    def order(rows: list[dict], order_by: str | None, order_dir: str | None,
              default: str) -> tuple[list[dict], str, str]:
        """Sorted by `order_by`; one that isn't a field sorts by `default`
        and is echoed back as given, as Vestige did."""
        key = order_by or default
        way = order_dir or "desc"
        return _sort(rows, key if key in ASSET_ORDER else default, way == "desc"), key[:64], way

    @router.get("/assets/list")
    async def asset_list(
            request: Request, network_id: int = 0, asset_ids: str | None = None,
            denominating_asset_id: int | None = 0, include_labels: str | None = None,
            exclude_labels: str | None = None, extended: bool | None = False,
            limit: int = Query(50, ge=1, le=250), offset: int = Query(0, ge=0),
            order_by: str | None = None,
            order_dir: str | None = Query("desc", pattern="^(asc|desc)$"),
            rank__lt: int | None = None, rank__gt: int | None = None,
            tvl__lt: float | None = None, tvl__gt: float | None = None,
            market_cap__lt: float | None = None, market_cap__gt: float | None = None,
            fully_diluted_market_cap__lt: float | None = None,
            fully_diluted_market_cap__gt: float | None = None,
            volume1d__lt: float | None = None, volume1d__gt: float | None = None,
            created_at__lt: int | None = None, created_at__gt: int | None = None):
        ids = parse_ids(asset_ids) if asset_ids else None
        include = parse_labels(include_labels)
        parse_labels(exclude_labels)
        ing = ingest(request)

        async def make():
            if network_id != NETWORK:
                return _json(page([], limit, offset, order_by or "id", order_dir or "desc"))
            rows = await detail_rows(ing, denominating_asset_id)
            if ids is not None:
                want = set(ids)
                rows = [r for r in rows if r["id"] in want]
            if include:
                rows = []    # we keep no labels yet
            bounds = (("rank", rank__lt, rank__gt), ("tvl", tvl__lt, tvl__gt),
                      ("market_cap", market_cap__lt, market_cap__gt),
                      ("fully_diluted_market_cap", fully_diluted_market_cap__lt,
                       fully_diluted_market_cap__gt),
                      ("volume1d", volume1d__lt, volume1d__gt),
                      ("created_at", created_at__lt, created_at__gt))
            for k, lt, gt in bounds:
                if lt is not None:
                    rows = [r for r in rows if r[k] < lt]
                if gt is not None:
                    rows = [r for r in rows if r[k] > gt]
            rows, key, way = order(rows, order_by, order_dir, "id")
            return _json(page(rows, limit, offset, key, way))

        return await cached(request, make)

    @router.get("/assets/search")
    async def asset_search(
            request: Request, query: str, network_id: int = 0, protocol_id: int | None = None,
            denominating_asset_id: int | None = 0, limit: int = Query(50, ge=1, le=250),
            offset: int = Query(0, ge=0), order_by: str | None = None,
            order_dir: str | None = Query("desc", pattern="^(asc|desc)$")):
        ing = ingest(request)
        q = query.strip().lower()[:64]

        async def make():
            if network_id != NETWORK or not q:
                return _json(page([], limit, offset, order_by or "tvl", order_dir or "desc"))
            rows = await detail_rows(ing, denominating_asset_id)
            rows = [r for r in rows if str(r["id"]) == q or q in (r["ticker"] or "").lower()
                    or q in (r["name"] or "").lower()]
            if protocol_id is not None:
                on = {a for p in ing.pools.pools.values() if p.protocol_id == protocol_id
                      for a in (p.asset_a, p.asset_b)}
                rows = [r for r in rows if r["id"] in on]
            rows, key, way = order(rows, order_by, order_dir, "tvl")
            return _json(page(rows, limit, offset, key, way))

        return await cached(request, make)

    @router.get("/assets/price")
    async def asset_price(request: Request, asset_ids: str, network_id: int = 0,
                          denominating_asset_id: int | None = 0):
        ids = parse_ids(asset_ids)
        ing = ingest(request)
        if network_id != NETWORK:
            return []
        denom = ALGO if denominating_asset_id is None else denominating_asset_id
        dp = ing.prices.price(denom)
        out = []
        for i in ids:
            p = ing.prices.price(i)
            a = ing.assets.get(i)
            price = 0.0
            if p is not None and dp is not None:
                price = (p.usd or 0.0) if denom == USDC else p.algo / dp.algo
            out.append({"network_id": NETWORK, "asset_id": i, "denominating_asset_id": denom,
                        "price": price,
                        "confidence": confidence(p.depth_algo) if p is not None else 0.0,
                        "total_lockup": (ing.pools.lockup(i) / 10**a.decimals
                                         if a is not None else 0.0)})
        return out

    def window(interval: int, start: int, end: int | None) -> tuple[int, int, int, int]:
        """(base interval, first bucket, end) of a candles/history request;
        Vestige's 406 past MAX_CANDLES buckets."""
        if interval < 60:
            raise HTTPException(400, "interval must be a multiple of 60 seconds")
        base = base_interval(interval)
        now = int(time.time())
        start = max(0, start)
        end = now if end is None else min(end, now)
        if start > MAX_TS or end > MAX_TS:
            raise HTTPException(400, "start and end are epoch seconds")
        first = start // interval * interval
        n = -(-(end - first) // interval) if end > first else 0
        if n > MAX_CANDLES or (end - first) // base > MAX_BASE_ROWS:
            raise HTTPException(406, "Too many candles")
        return base, first, end, n

    async def bars(ing, asset: int, interval: int, start: int, end: int | None,
                   denom: int) -> list[tuple]:
        base, first, end, n = window(interval, start, end)
        if n == 0:
            return []
        rows = await ing.store.candle_rows(asset, base, first, end)
        b = roll(rows, interval, first, end)
        dbars = None
        if denom not in (ALGO, USDC):
            if denom == asset:
                dbars = b
            else:
                dbars = roll(await ing.store.candle_rows(denom, base, first, end), interval,
                             first, end)
        return in_denom(b, denom, dbars)

    @router.get("/assets/{asset_id}/candles")
    async def candles(request: Request, asset_id: int, interval: int, start: int,
                      network_id: int = 0, end: int | None = None,
                      denominating_asset_id: int | None = 0,
                      volume_in_denominating_asset: bool | None = False):
        ing = ingest(request)
        need_store(ing)
        denom = ALGO if denominating_asset_id is None else denominating_asset_id

        async def make():
            if network_id != NETWORK:
                return _json([])
            out = [{"network_id": NETWORK, "asset_id": asset_id, "interval": interval,
                    "denominating_asset_id": denom, "timestamp": b.t,
                    "open": o, "high": h, "low": lo, "close": c,
                    "volume": v if volume_in_denominating_asset else b.units,
                    "confidence": confidence(b.depth)}
                   for o, h, lo, c, v, b in await bars(ing, asset_id, interval, start, end,
                                                       denom)]
            return _json(out)

        return await cached(request, make)

    @router.get("/assets/{asset_id}/history")
    async def history(request: Request, asset_id: int, interval: int, start: int,
                      network_id: int = 0, end: int | None = None,
                      denominating_asset_id: int | None = 0,
                      volume_in_denominating_asset: bool | None = True):
        ing = ingest(request)
        need_store(ing)
        denom = ALGO if denominating_asset_id is None else denominating_asset_id

        async def make():
            if network_id != NETWORK:
                return _json([])
            out = [{"network_id": NETWORK, "asset_id": asset_id, "interval": interval,
                    "denominating_asset_id": denom, "timestamp": b.t,
                    "volume": v if volume_in_denominating_asset else b.units,
                    "tvl": b.lockup or 0.0, "swaps": b.swaps,
                    "vwap": v / b.units if b.units else c,
                    "confidence": confidence(b.depth)}
                   for _, _, _, c, v, b in await bars(ing, asset_id, interval, start, end,
                                                      denom)]
            return _json(out)

        return await cached(request, make)

    @router.get("/pools")
    async def pools(request: Request, network_id: int = 0, protocol_id: int | None = None,
                    other_protocol_id: int | None = None, asset_1_id: int | None = None,
                    asset_2_id: int | None = None, limit: int = Query(50, ge=1, le=250),
                    offset: int = Query(0, ge=0), order_by: str | None = None,
                    order_dir: str | None = Query("desc", pattern="^(asc|desc)$")):
        ing = ingest(request)
        key = (order_by or "id")[:64]     # echoed; not a field: sorted by id
        sort_key = key if key in POOL_ORDER else "id"
        way = order_dir or "desc"

        async def make():
            if network_id != NETWORK:
                return _json(page([], limit, offset, key, way))
            extras = await state.pools(ing)
            book = list(ing.pools.pools.values())
            pairs = None
            if other_protocol_id is not None:
                pairs = {(p.asset_a, p.asset_b) for p in book if p.protocol_id == other_protocol_id}
            rows = []
            for p in book:
                if protocol_id is not None and p.protocol_id != protocol_id:
                    continue
                if pairs is not None and (p.asset_a, p.asset_b) not in pairs:
                    continue
                if asset_1_id is not None and p.asset_a != asset_1_id:
                    continue
                if asset_2_id is not None and p.asset_b != asset_2_id:
                    continue
                ex = extras.get(p.address, {})
                created = ex.get("created_ts") or ex.get("first_ts") or p.ts
                rows.append({
                    "id": pool_id(p.address), "network_id": NETWORK,
                    "protocol_id": p.protocol_id, "created_at": created,
                    "updated_at": p.ts or created, "address": p.address,
                    "application_id": p.app_id,
                    "fee": (ex.get("fee_ppm") if ex.get("fee_ppm") is not None
                            else DEFAULT_FEE_PPM.get(p.protocol_id, 3000)),
                    "token_id": ex.get("token_id") or 0,
                    "token_supply": ex.get("token_supply") or 0,
                    "asset_1_id": p.asset_a, "asset_1_supply": p.reserve_a,
                    "asset_2_id": p.asset_b, "asset_2_supply": p.reserve_b,
                })
            rows.sort(key=lambda r: (r[sort_key], r["id"]), reverse=way == "desc")
            return _json(page(rows, limit, offset, key, way))

        return await cached(request, make)

    @router.get("/swaps")
    async def swaps(request: Request, network_id: int = 0, start: int = 0,
                    end: int | None = None, asset_id: int | None = None,
                    address: str | None = None, executor: str | None = None,
                    next: int | None = None, denominating_asset_id: int = 0,
                    limit: int = Query(50, ge=1, le=250),
                    order_by: str | None = Query("offset", pattern="^(offset|value)$"),
                    order_dir: str | None = Query("desc", pattern="^(asc|desc)$")):
        ing = ingest(request)
        need_store(ing)
        for s in (address, executor):
            if s is not None and len(s) > 58:
                raise HTTPException(400, "not an Algorand address")
        way = order_dir or "desc"
        denom = denominating_asset_id

        async def make():
            if network_id != NETWORK:
                return _json({"results": [], "extra": {}, "limit": limit, "next": None,
                              "order_dir": way})
            rows = await ing.store.swaps_page(
                asset=asset_id, address=address, executor=executor,
                start=max(0, start), end=end, after=next, limit=limit,
                by_value=order_by == "value", desc=way == "desc",
                denom=None if denom in (ALGO, USDC) else denom)
            out, seen = [], set()
            for r in rows:
                out.append(swap_row(ing.assets, r, denom))
                seen |= {r["asset_in"], r["asset_out"]}
            extra = {}
            for i in seen:
                a = ing.assets.get(i)
                if a is not None:
                    extra[str(i)] = {"ticker": clean_text(a.ticker, 16) or None,
                                     "image": safe_logo(a.logo)}
            return _json({"results": out, "extra": extra, "limit": limit,
                          "next": str(rows[-1]["txn_offset"]) if len(rows) == limit else None,
                          "order_dir": way})

        return await cached(request, make)

    return router


async def not_offered():
    raise HTTPException(501, "Not offered by this API: see docs/compat.md for what is")


def swap_row(assets, r: dict, denom: int) -> dict:
    """A stored pool swap as Vestige's SwapSerializer (type 0): deltas are
    the pool's side, in whole units; both legs valued at the swap's value."""
    def dec(aid: int) -> int:
        a = assets.get(aid)
        return a.decimals if a is not None else 0

    a1, a2 = max(r["asset_in"], r["asset_out"]), min(r["asset_in"], r["asset_out"])
    delta = {r["asset_in"]: units(r["amount_in"], dec(r["asset_in"])),
             r["asset_out"]: -units(r["amount_out"], dec(r["asset_out"]))}
    out = {"type": 0, "network_id": NETWORK, "protocol_id": r["protocol_id"],
           "asset_1_id": a1, "asset_2_id": a2, "offset": r["txn_offset"], "block": r["round"],
           "timestamp": int(r["ts"].timestamp()), "group": r["grp"] or "",
           "address": r["trader"]}
    if r["executor"]:
        out["executor"] = r["executor"]
    out["asset_1_delta"] = delta[a1]
    out["asset_2_delta"] = delta[a2]
    usd = r["usd"]
    value = None
    if usd is not None:
        if denom == USDC:
            value = usd
        elif denom == ALGO:
            value = usd / r["algo_usd"] if r["algo_usd"] else None
        elif r.get("denom_usd"):
            value = usd / r["denom_usd"]
    # Required by the spec (nullable), so kept even when unknown.
    out["asset_1_delta_value"] = value
    out["asset_2_delta_value"] = value
    return out
