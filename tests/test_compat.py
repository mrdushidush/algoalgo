"""The Vestige-compatible API (adx.api.compat) against the spec it copies,
docs/vestige-openapi-v4.json: every served path takes the spec's
parameters, and every answer fits the spec's schema. Then its values on a
small market held in memory, its pure helpers, and the database reads
behind it (see conftest.py)."""

import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from algosdk import encoding

from adx.api.app import create_app
from adx.api.compat import (MAX_CANDLES, confidence, parse_ids, pool_id, roll, swap_row)
from adx.api.gate import TTLCache
from adx.config import Settings
from adx.decode.swap import (PROTOCOL_PACT, PROTOCOL_PACT_STABLE, PROTOCOL_TINYMAN_V1_1,
                             PROTOCOL_TINYMAN_V2)
from adx.market.assets import ALGO, USDC, AssetBook
from adx.market.enrich import ZERO_ADDRESS, pool_state_info, role
from adx.market.pools import Pool, PoolBook
from adx.market.prices import Prices

SPEC = json.loads((Path(__file__).parent.parent / "docs" / "vestige-openapi-v4.json")
                  .read_text(encoding="utf-8"))
SERVED = ["/ping", "/networks", "/networks/{network_id}", "/protocols",
          "/protocols/{protocol_id}", "/assets", "/assets/list", "/assets/search",
          "/assets/price", "/assets/{asset_id}/candles", "/assets/{asset_id}/history",
          "/pools", "/swaps"]
X, Y = 1_000_001, 1_000_002      # made-up assets, each with an ALGO pool
T0 = 1_796_000_400               # a 5-minute and hour boundary


def addr(i: int) -> str:
    return encoding.encode_address(bytes([i]) * 32)


# -- the spec ----------------------------------------------------------------

def resolve(schema: dict) -> dict:
    while "$ref" in schema:
        schema = SPEC["components"]["schemas"][schema["$ref"].split("/")[-1]]
    return schema


TYPES = {"integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
         "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
         "string": lambda v: isinstance(v, str), "boolean": lambda v: isinstance(v, bool),
         "null": lambda v: v is None, "array": lambda v: isinstance(v, list),
         "object": lambda v: isinstance(v, dict)}


def check(schema: dict, value, path: str = "$") -> None:
    """`value` fits `schema` (the subset of JSON Schema the spec uses):
    types, required fields, no fields the spec doesn't have."""
    schema = resolve(schema)
    if "anyOf" in schema:
        errors = []
        for s in schema["anyOf"]:
            try:
                return check(s, value, path)
            except AssertionError as e:
                errors.append(str(e))
        raise AssertionError(f"{path}: fits none of {errors}")
    t = schema.get("type")
    if t is None:
        return
    assert TYPES[t](value), f"{path}: {value!r} is not {t}"
    if t == "array":
        for i, v in enumerate(value):
            check(schema.get("items", {}), v, f"{path}[{i}]")
    elif t == "object":
        props = schema.get("properties", {})
        for k in schema.get("required", []):
            assert k in value, f"{path}: no {k}"
        extra = schema.get("additionalProperties")
        for k, v in value.items():
            if k in props:
                check(props[k], v, f"{path}.{k}")
            elif isinstance(extra, dict):
                check(extra, v, f"{path}.{k}")
            else:
                raise AssertionError(f"{path}: {k} is not in the spec")


def response_schema(path: str) -> dict:
    return SPEC["paths"][path]["get"]["responses"]["200"]["content"]["application/json"]["schema"]


def fits(path: str, body) -> None:
    check(response_schema(path), body)


def settings(**kw) -> Settings:
    return Settings(compat_prefix="/api", http_per_minute=1e6, http_burst=10**6, dsn="", **kw)


def test_every_served_path_takes_the_specs_parameters():
    ours = create_app(settings()).openapi()["paths"]
    for path in SERVED:
        spec = {p["name"]: p for p in SPEC["paths"][path]["get"].get("parameters", [])}
        mine = {p["name"]: p for p in ours["/api" + path]["get"].get("parameters", [])}
        assert mine.keys() == spec.keys(), path
        for name, p in spec.items():
            assert (mine[name]["in"], mine[name].get("required", False), mine[name]["schema"]) \
                == (p["in"], p.get("required", False), p["schema"]), (path, name)


# -- a market in memory ------------------------------------------------------

class FakeStore:
    """What the endpoints read from the database, canned."""

    def __init__(self):
        self.swaps_args = None

    async def window_stats(self, now):
        return {X: {"n1h": 2, "v1h": 4.0, "va1h": 20.0, "n1d": 5, "v1d": 10.0, "va1d": 50.0,
                    "n7d": 9, "v7d": 18.0, "va7d": 90.0,
                    "p1h": (0.36, 1.8), "p1d": (0.4, 2.0), "p7d": (0.2, 1.0)}}

    async def asset_extras(self, ids=None):
        # X's reserve holds all but a millionth of its supply (10^6 of 10^12 units).
        rows = {X: {"id": X, "total": 10**15, "url": "https://x.example", "creator": addr(9),
                    "manager": addr(8), "reserve": addr(7), "freeze": None, "clawback": None,
                    "roles_read": True, "created_round": 5, "created_ts": T0 - 86400,
                    "updated": T0, "reserve_amount": 10**15 - 10**12},
                Y: {"id": Y, "total": 10**9, "url": "", "creator": addr(9), "manager": None,
                    "reserve": None, "freeze": None, "clawback": None, "roles_read": False,
                    "created_round": None, "created_ts": None, "updated": T0,
                    "reserve_amount": None}}
        return {k: v for k, v in rows.items() if ids is None or k in ids}

    async def pool_extras(self):
        return {addr(2): {"token_id": 77, "token_supply": 123456, "fee_ppm": 2500,
                          "created_ts": T0 - 7200, "first_ts": T0 - 3600}}

    async def candle_rows(self, asset, interval, start, end):
        def row(t, c, swaps=0, units=0.0):
            return {"t": t, "open": c, "high": c, "low": c, "close": c, "open_algo": c * 5,
                    "high_algo": c * 5, "low_algo": c * 5, "close_algo": c * 5, "depth": 2000.0,
                    "swaps": swaps, "vol": units * c, "vol_algo": units * c * 5,
                    "units": units, "lockup": 1000.0}
        if asset != X:
            return []
        rows = [row(T0 - 300, 0.4), row(T0, 0.4, 1, 10.0), row(T0 + 600, 0.5, 2, 4.0)]
        return [r for r in rows if r["t"] < end]

    async def swaps_page(self, **kw):
        self.swaps_args = kw
        return [{"ts": datetime.fromtimestamp(T0, UTC), "round": 7, "txn_offset": 1234,
                 "grp": "Zw==", "protocol_id": PROTOCOL_TINYMAN_V2, "trader": addr(5),
                 "executor": None, "asset_in": ALGO, "amount_in": 2_000_000,
                 "asset_out": X, "amount_out": 990_000, "usd": 0.4, "algo_usd": 0.2,
                 "denom_usd": None}]


def market() -> SimpleNamespace:
    book = AssetBook(None, None)
    book.load_rows([
        {"id": USDC, "ticker": "USDC", "name": "USDC", "decimals": 6, "total": 10**16},
        {"id": X, "ticker": "XX", "name": "Ex", "decimals": 6, "total": 10**15},
        {"id": Y, "ticker": "YY", "name": "Why", "decimals": 3, "total": 10**9},
    ])
    pools = PoolBook()
    # ALGO = $0.2; X = 2 ALGO over 2,000 ALGO of depth; Y = 1 ALGO (0.5 X).
    pools.add(Pool(addr(1), PROTOCOL_TINYMAN_V2, 1, USDC, ALGO, 20_000 * 10**6,
                   100_000 * 10**6, 10, T0))
    pools.add(Pool(addr(2), PROTOCOL_TINYMAN_V2, 1, X, ALGO, 1_000 * 10**6, 2_000 * 10**6, 10, T0))
    pools.add(Pool(addr(3), PROTOCOL_PACT, 2, Y, ALGO, 200 * 10**3, 200 * 10**6, 10, T0))
    prices = Prices(pools, lambda a: book.get(a).decimals)
    prices.refresh()
    return SimpleNamespace(assets=book, pools=pools, prices=prices, store=FakeStore(),
                           round=10, tip=11, live=True,
                           status=lambda: {"round": 10, "tip": 11, "lag": 1, "age": 3,
                                           "live": True})


def client(ing) -> httpx.AsyncClient:
    app = create_app(settings())
    app.state.ingest = ing
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


async def test_every_answer_fits_the_spec():
    calls = [
        ("/ping", ""), ("/networks", ""), ("/networks/{network_id}", "/networks/0"),
        ("/protocols", ""), ("/protocols/{protocol_id}", "/protocols/2"),
        ("/assets", "/assets?asset_ids=0,1000001,1000002,5"),
        ("/assets/list", ""), ("/assets/list", "/assets/list?denominating_asset_id=31566704"),
        ("/assets/list", f"/assets/list?denominating_asset_id={X}&order_by=tvl&limit=2"),
        ("/assets/search", "/assets/search?query=ex"),
        ("/assets/price", f"/assets/price?asset_ids=0,{X},{Y},99"),
        ("/assets/{asset_id}/candles", f"/assets/{X}/candles?interval=300&start={T0 - 600}"
                                       f"&end={T0 + 1200}"),
        ("/assets/{asset_id}/candles", f"/assets/{X}/candles?interval=3600&start={T0}"
                                       f"&end={T0 + 3600}&denominating_asset_id={USDC}"),
        ("/assets/{asset_id}/history", f"/assets/{X}/history?interval=300&start={T0}"
                                       f"&end={T0 + 1200}"),
        ("/pools", ""), ("/pools", "/pools?asset_2_id=0&order_by=asset_2_supply"),
        ("/swaps", ""), ("/swaps", f"/swaps?asset_id={X}&denominating_asset_id={USDC}"),
    ]
    async with client(market()) as c:
        for path, url in calls:
            r = await c.get("/api" + (url or path))
            assert r.status_code == 200, (url, r.text)
            fits(path, r.json())
            assert r.headers["access-control-allow-origin"] == "*"


async def test_prices_in_any_denomination_and_unknown_assets_at_zero():
    async with client(market()) as c:
        def by_id(r):
            return {p["asset_id"]: p for p in r.json()}
        algo = by_id(await c.get(f"/api/assets/price?asset_ids={X},{Y},0,99"))
        assert algo[X]["price"] == pytest.approx(2.0) and algo[0]["price"] == 1.0
        assert algo[Y]["price"] == pytest.approx(1.0)               # 0.5 X
        assert algo[X]["confidence"] == pytest.approx(2000 / 3000)
        assert algo[0]["confidence"] == 1.0
        assert algo[X]["total_lockup"] == pytest.approx(1000.0)
        assert (algo[99]["price"], algo[99]["confidence"], algo[99]["total_lockup"]) == (0, 0, 0)
        usd = by_id(await c.get(f"/api/assets/price?asset_ids={X}&denominating_asset_id={USDC}"))
        assert usd[X]["price"] == pytest.approx(0.4) and usd[X]["denominating_asset_id"] == USDC
        in_x = by_id(await c.get(f"/api/assets/price?asset_ids={Y}&denominating_asset_id={X}"))
        assert in_x[Y]["price"] == pytest.approx(0.5)

        r = await c.get("/api/assets/price?asset_ids=1,x")
        assert (r.status_code, r.json()) == (400, {"detail": "Invalid asset list"})
        r = await c.get("/api/assets/price")
        assert r.status_code == 422 and r.json()["detail"][0]["loc"] == ["query", "asset_ids"]


async def test_the_asset_list_ranks_by_tvl_and_converts_its_values():
    async with client(market()) as c:
        body = (await c.get("/api/assets/list?order_by=rank&order_dir=asc")).json()
        rows = {r["id"]: r for r in body["results"]}
        assert [r["id"] for r in body["results"]] == [ALGO, USDC, X, Y]
        assert body["count"] == 4 and body["order_by"] == "rank"
        x = rows[X]
        assert (x["price"], x["price1h"], x["price1d"], x["price7d"]) == pytest.approx(
            (2.0, 1.8, 2.0, 1.0))
        assert (x["volume1d"], x["swaps1d"], x["swaps7d"]) == (50.0, 5, 9)
        assert x["total_supply"] == 10**9 and x["fully_diluted_market_cap"] == pytest.approx(2e9)
        # Outside its reserve: 10^6 units at 2 ALGO, within 1000x its TVL.
        assert (x["circulating_supply"], x["market_cap"]) == pytest.approx((1e6, 2e6))
        assert x["tvl"] == pytest.approx(4000)    # its pool, both sides, in ALGO
        # Y's roles weren't read: unknown, 0.
        assert (rows[Y]["circulating_supply"], rows[Y]["market_cap"]) == (0.0, 0.0)
        assert x["created_at"] == T0 - 86400 and x["labels"] == []

        usd = {r["id"]: r for r in (await c.get(
            f"/api/assets/list?denominating_asset_id={USDC}")).json()["results"]}
        assert (usd[X]["price"], usd[X]["price1h"], usd[X]["volume1d"]) == pytest.approx(
            (0.4, 0.36, 10.0))
        assert usd[X]["tvl"] == pytest.approx(4000 * 0.2)

        # Filters, and an unknown order_by echoed back (sorted by id), as Vestige did.
        body = (await c.get("/api/assets/list?tvl__gt=1000&order_by=bogus&limit=1")).json()
        assert body["order_by"] == "bogus" and body["count"] == 3
        assert [r["id"] for r in body["results"]] == [USDC]    # by id, desc
        body = (await c.get(f"/api/assets/list?asset_ids={Y},{X}&include_labels=3")).json()
        assert body["count"] == 0


async def test_assets_are_served_once_their_roles_were_read():
    async with client(market()) as c:
        body = (await c.get(f"/api/assets?asset_ids={X},{Y},0")).json()
        assert [a["id"] for a in body] == [X, ALGO]
        x = body[0]
        assert (x["manager"], x["reserve"], x["total_supply"], x["decimals"]) == (
            addr(8), addr(7), 10**15, 6)


async def test_candles_open_at_the_last_close_fill_gaps_and_cap_at_5000():
    async with client(market()) as c:
        body = (await c.get(f"/api/assets/{X}/candles?interval=300&start={T0}"
                            f"&end={T0 + 1200}")).json()
        assert [(b["timestamp"] - T0, b["open"], b["close"], b["volume"]) for b in body] == [
            (0, 2.0, 2.0, 10.0), (300, 2.0, 2.0, 0.0), (600, 2.0, 2.5, 4.0),
            (900, 2.5, 2.5, 0.0)]
        usd = (await c.get(f"/api/assets/{X}/candles?interval=600&start={T0}&end={T0 + 1200}"
                           f"&denominating_asset_id={USDC}&volume_in_denominating_asset=true"
                           )).json()
        assert [(b["open"], b["high"], b["close"], b["volume"]) for b in usd] == [
            (0.4, 0.4, 0.4, 4.0), (0.4, 0.5, 0.5, 2.0)]
        hist = (await c.get(f"/api/assets/{X}/history?interval=600&start={T0}"
                            f"&end={T0 + 1200}")).json()
        assert [(h["volume"], h["swaps"], h["vwap"], h["tvl"]) for h in hist] == [
            (20.0, 1, 2.0, 1000.0), (10.0, 2, 2.5, 1000.0)]

        r = await c.get(f"/api/assets/{X}/candles?interval=60&start={T0}"
                        f"&end={T0 + 60 * (MAX_CANDLES + 1)}")
        assert (r.status_code, r.json()) == (406, {"detail": "Too many candles"})
        r = await c.get(f"/api/assets/{X}/candles?interval=90&start={T0}")
        assert r.status_code == 400


async def test_pools_and_swaps_as_vestige_shapes_them():
    ing = market()
    async with client(ing) as c:
        body = (await c.get("/api/pools?order_by=asset_2_supply")).json()
        assert [p["address"] for p in body["results"]] == [addr(1), addr(2), addr(3)]
        p2 = next(p for p in body["results"] if p["address"] == addr(2))
        assert (p2["fee"], p2["token_id"], p2["token_supply"], p2["created_at"]) == (
            2500, 77, 123456, T0 - 7200)
        p3 = next(p for p in body["results"] if p["address"] == addr(3))
        assert (p3["fee"], p3["token_id"], p3["asset_1_id"], p3["asset_2_id"]) == (3000, 0, Y, ALGO)
        # Pools of a pair that also has a pool on Pact.
        body = (await c.get(f"/api/pools?other_protocol_id={PROTOCOL_PACT}"
                            f"&protocol_id={PROTOCOL_TINYMAN_V2}")).json()
        assert body["count"] == 0

        body = (await c.get(f"/api/swaps?asset_id={X}&limit=1&next=99&order_by=value")).json()
        assert ing.store.swaps_args["after"] == 99 and ing.store.swaps_args["by_value"]
        (s,) = body["results"]
        assert (s["asset_1_id"], s["asset_2_id"]) == (X, ALGO)
        # The pool's side: it took 2 ALGO and paid 0.99 X.
        assert (s["asset_1_delta"], s["asset_2_delta"]) == (-0.99, 2.0)
        assert s["asset_1_delta_value"] == pytest.approx(2.0) and "executor" not in s
        assert body["next"] == "1234" and set(body["extra"]) == {"0", str(X)}


async def test_cors_for_any_page_and_501_for_the_rest_of_v4():
    async with client(market()) as c:
        r = await c.options("/api/assets/list", headers={
            "Origin": "https://example.com", "Access-Control-Request-Method": "GET"})
        assert r.status_code == 204 and r.headers["access-control-allow-origin"] == "*"
        for method, path in (("GET", "/api/vaults"), ("GET", "/api/protocols/volume"),
                             ("POST", "/api/swap/v4/transactions"), ("GET", "/api/usage")):
            r = await c.request(method, path)
            assert r.status_code == 501, path
        assert (await c.get("/api/protocols/9")).status_code == 404
        assert (await c.get("/api/networks/1")).status_code == 404
        # The page's own API keeps its own origins.
        r = await c.get("/v1/health", headers={"Origin": "https://example.com"})
        assert "access-control-allow-origin" not in r.headers


# -- the parts ---------------------------------------------------------------

async def test_the_pond_gets_the_day_and_the_week_from_one_cached_answer():
    ing = market()
    calls = []

    class Store(FakeStore):
        async def window_stats(self, now):
            calls.append(now)
            out = await super().window_stats(now)
            out[X].update({"b1d": 6.0, "s1d": 4.0, "b7d": 10.0, "s7d": 8.0})
            out[ALGO] = {"p1d": (0.25, 1.0), "p7d": (0.1, 1.0)}
            out[USDC] = {"n1d": 3, "v1d": 99.0, "n7d": 3, "v7d": 99.0, "p1d": (1.0, 5.0)}
            out[Y] = {"n7d": 1, "v7d": 1.0, "p7d": (0.3, 1.5)}
            return out

    ing.store = Store()
    async with client(ing) as c:
        r = await c.get("/v1/assets/window")
        again = await c.get("/v1/assets/window")
    assert r.status_code == 200 and again.text == r.text and len(calls) == 1
    j = r.json()
    # Most volume over the week first; a stablecoin never; ALGO always, to convert by.
    assert [a["id"] for a in j["assets"]] == [X, Y, ALGO]
    x, y, algo = j["assets"]
    assert (x["p"], x["pa"], x["d"]) == (0.4, 2.0, 2000.0)
    assert x["day"] == {"then": 0.4, "n": 5, "v": 10.0, "b": 6.0, "s": 4.0}
    assert x["week"] == {"then": 0.2, "n": 9, "v": 18.0, "b": 10.0, "s": 8.0}
    assert y["day"] == {"then": None, "n": 0, "v": 0.0, "b": 0.0, "s": 0.0}
    assert (algo["p"], algo["d"], algo["day"]["then"]) == (0.2, None, 0.25)
    assert {X, Y} <= {int(k) for k in j["meta"]} and j["meta"][str(X)]["ticker"] == "XX"


async def test_the_pages_table_in_usd_with_market_caps_and_week_lines():
    ing = market()

    class Store(FakeStore):
        async def sparks(self, start, step):
            return {X: [(start + step, 0.3), (start + 3 * step, 0.5)], 99: [(start, 1.0)]}

    ing.store = Store()
    app = create_app(settings())
    app.state.ingest = ing
    app.state.enricher = SimpleNamespace(algo_money=8_000_000_000 * 10**6)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        r = await c.get("/v1/assets/table")
        again = await c.get("/v1/assets/table")
        s = await c.get("/v1/assets/sparks")
    assert r.status_code == 200 and again.text == r.text
    j = r.json()
    assert [a["id"] for a in j["assets"]] == [ALGO, USDC, X, Y]     # by TVL
    algo, _, x, y = j["assets"]
    assert (x["rank"], x["p"], x["pa"], x["then"]) == (3, 0.4, 2.0, [0.36, 0.4, 0.2])
    assert (x["v"], x["n"]) == ([4.0, 10.0, 18.0], [2, 5, 9])
    assert (x["tvl"], x["mc"], x["circ"], x["supply"]) == pytest.approx((800, 4e5, 1e6, 1e9))
    assert algo["created"] and {"created"} <= set(x)
    assert x["fdv"] is None             # 2e9 ALGO on 4,000 ALGO of TVL: past the cap
    assert (y["mc"], y["circ"], y["then"]) == (None, None, [None, None, None])
    # ALGO: the ledger's money in accounts, and no cap.
    assert (algo["p"], algo["mc"], algo["fdv"]) == pytest.approx((0.2, 1.6e9, 2e9))
    assert j["meta"][str(X)]["ticker"] == "XX" and j["algo_usd"] == 0.2

    sp = s.json()
    assert sp["step"] == 4 * 3600 and set(sp["sparks"]) == {str(X)}    # 99: no row
    line = sp["sparks"][str(X)]
    # From its close a week ago, carried over buckets with no trade; then its price now.
    assert len(line) == 42 and line[:5] == [0.2, 0.3, 0.3, 0.5, 0.5] and line[-1] == 0.4


def test_circulating_supply_is_what_the_reserve_doesnt_hold():
    from adx.api.compat import circulating
    read = {"roles_read": True, "reserve": addr(7)}
    assert circulating(X, 1000, {**read, "reserve_amount": 900}, None) == 100
    assert circulating(X, 1000, {**read, "reserve_amount": 2000}, None) == 0
    assert circulating(X, 1000, {**read, "reserve_amount": None}, None) is None  # not read yet
    assert circulating(X, 1000, {"roles_read": True, "reserve": None}, None) == 1000
    assert circulating(X, 1000, {"roles_read": False}, None) is None
    assert circulating(ALGO, 10**16, {}, 9 * 10**15) == 9 * 10**15
    assert circulating(ALGO, 10**16, {}, None) is None


def test_a_thin_pool_cant_price_a_deep_one_into_tvl():
    from adx.api.compat import pool_value_algo

    ing = market()
    junk, other = 2_000_001, 2_000_002
    for a in (junk, other):
        ing.assets.load_rows([{"id": a, "ticker": "J", "name": "J", "decimals": 0, "total": 10**13}])
    # junk = 1 ALGO from a pool holding 1 ALGO; then 10^12 junk against other.
    thin = Pool(addr(4), PROTOCOL_TINYMAN_V2, 1, junk, ALGO, 1, 10**6, 10, T0)
    deep = Pool(addr(5), PROTOCOL_TINYMAN_V2, 1, other, junk, 10**12, 10**12, 10, T0)
    ing.pools.add(thin)
    ing.pools.add(deep)
    ing.prices.refresh()
    # other is priced through junk, so it is only as deep as junk: 1 ALGO, not
    # the 10^12 ALGO of junk it pools with (adx.market.prices).
    assert ing.prices.price(other).depth_algo == pytest.approx(1.0)
    assert ing.prices.price(junk).algo == 1.0
    assert pool_value_algo(thin, ing.prices) == pytest.approx(2.0)
    assert pool_value_algo(deep, ing.prices) == pytest.approx(2.0)
    # With ALGO or USDC on a side: twice that side.
    assert pool_value_algo(ing.pools.pools[addr(1)], ing.prices) == pytest.approx(200_000)
    assert pool_value_algo(ing.pools.pools[addr(2)], ing.prices) == pytest.approx(4_000)
    # A StableSwap pool keeps no equal value on its sides: both count, each
    # at most its depth (USDC = 5 ALGO; X = 2 ALGO over 2,000 ALGO of depth).
    stable = Pool(addr(6), PROTOCOL_PACT_STABLE, 3, X, USDC, 300 * 10**6, 700 * 10**6, 10, T0)
    assert pool_value_algo(stable, ing.prices) == pytest.approx(700 * 5 + 300 * 2)
    heavy = Pool(addr(7), PROTOCOL_PACT_STABLE, 3, X, USDC, 3_000 * 10**6, 700 * 10**6, 10, T0)
    assert pool_value_algo(heavy, ing.prices) == pytest.approx(700 * 5 + 2_000)


def test_confidence_ids_and_pool_ids():
    assert confidence(None) == confidence(float("inf")) == 1.0
    assert confidence(1000.0) == 0.5 and confidence(0.0) == 0.0
    assert parse_ids("3, 1,3") == [3, 1]
    for bad in ("", "a", "-1", ",".join(["1"] * 0) or ",", str(2**64)):
        with pytest.raises(Exception):
            parse_ids(bad)
    a, b = pool_id(addr(1)), pool_id(addr(2))
    assert a != b and 0 < a < 2**53 and pool_id(addr(1)) == a


def test_roll_opens_at_the_close_before_and_fills_until_the_end():
    def r(t, o, h, lo, c, units=0.0):
        return {"t": t, "open": o, "high": h, "low": lo, "close": c, "open_algo": o,
                "high_algo": h, "low_algo": lo, "close_algo": c, "swaps": int(units),
                "vol": units, "vol_algo": units, "units": units, "depth": 1.0, "lockup": 5.0}
    rows = [r(0, 1, 1, 1, 1.0), r(120, 1.1, 1.3, 0.9, 1.2, 2), r(300, 1.5, 1.5, 1.5, 1.5, 1)]
    bars = roll(rows, 120, 120, 480)
    assert [(b.t, b.o[0], b.h[0], b.l[0], b.c[0], b.units) for b in bars] == [
        (120, 1.0, 1.3, 0.9, 1.2, 2.0),     # opens at the close before the window
        (240, 1.2, 1.5, 1.2, 1.5, 1.0),
        (360, 1.5, 1.5, 1.5, 1.5, 0.0),     # no trades: flat at the last close
    ]
    # Nothing before the first price.
    assert [b.t for b in roll(rows[1:], 60, 0, 240)] == [120, 180]


def test_a_swap_from_the_pools_side_valued_in_the_denomination():
    assets = {X: SimpleNamespace(decimals=6), ALGO: SimpleNamespace(decimals=6)}
    row = {"ts": datetime.fromtimestamp(T0, UTC), "round": 7, "txn_offset": 5, "grp": None,
           "protocol_id": 2, "trader": "T", "executor": "E", "asset_in": X,
           "amount_in": 3_000_000, "asset_out": ALGO, "amount_out": 6_000_000, "usd": 1.2,
           "algo_usd": 0.2, "denom_usd": 0.4}
    s = swap_row(assets, row, ALGO)
    assert (s["asset_1_id"], s["asset_1_delta"], s["asset_2_delta"]) == (X, 3.0, -6.0)
    assert (s["group"], s["executor"], s["timestamp"]) == ("", "E", T0)
    assert s["asset_1_delta_value"] == pytest.approx(6.0)
    assert swap_row(assets, row, USDC)["asset_2_delta_value"] == 1.2
    assert swap_row(assets, row, X)["asset_1_delta_value"] == pytest.approx(3.0)
    assert swap_row(assets, {**row, "usd": None}, ALGO)["asset_1_delta_value"] is None
    fits("/swaps", {"results": [s], "extra": {}, "limit": 1, "next": None, "order_dir": "desc"})


def test_pool_state_gives_its_lp_token_supply_and_fee():
    assert pool_state_info(PROTOCOL_TINYMAN_V2, {
        "pool_token_asset_id": 77, "issued_pool_tokens": 500, "total_fee_share": 30}) == (
        77, 500, 3000)
    assert pool_state_info(PROTOCOL_TINYMAN_V2, {"asset_1_id": 1}) is None
    assert pool_state_info(PROTOCOL_TINYMAN_V1_1, {"lt": 9, "ilt": 4}) == (9, 4, 3000)
    cfg = (5).to_bytes(8, "big") + (0).to_bytes(8, "big") + (25).to_bytes(8, "big")
    assert pool_state_info(PROTOCOL_PACT, {"LTID": 3, "L": 8, "CONFIG": cfg}) == (3, 8, 2500)
    assert pool_state_info(PROTOCOL_PACT_STABLE, {"LTID": 3, "FEE_BPS": 10}) == (3, 0, 1000)
    assert pool_state_info(PROTOCOL_PACT, None) is None
    assert role(ZERO_ADDRESS) is None and role("") is None and role(addr(1)) == addr(1)


def test_pool_state_gives_its_reserves_as_the_decoders_read_them():
    from adx.market.enrich import pool_state_reserves

    v2 = Pool(addr(1), PROTOCOL_TINYMAN_V2, 1, USDC, ALGO)
    assert pool_state_reserves(v2, {"asset_1_reserves": 5, "asset_2_reserves": 7}) == (5, 7)
    assert pool_state_reserves(v2, {"asset_1_reserves": 5}) is None
    assert pool_state_reserves(v2, None) is None and pool_state_reserves(v2, {}) is None
    v1 = Pool(addr(1), PROTOCOL_TINYMAN_V1_1, 1, USDC, ALGO)
    assert pool_state_reserves(v1, {"s1": 0, "s2": 0}) == (0, 0)    # drained
    # Pact: "A" is CONFIG's primary asset (here the lower id), "B" the secondary.
    pact = Pool(addr(1), PROTOCOL_PACT, 2, USDC, ALGO)
    cfg = ALGO.to_bytes(8, "big") + USDC.to_bytes(8, "big") + (30).to_bytes(8, "big")
    assert pool_state_reserves(pact, {"CONFIG": cfg, "A": 9, "B": 4}) == (4, 9)
    wrong = X.to_bytes(8, "big") + USDC.to_bytes(8, "big")
    assert pool_state_reserves(pact, {"CONFIG": wrong, "A": 9, "B": 4}) is None


async def test_an_idle_pool_takes_the_reserves_its_state_holds():
    from adx.market.enrich import Enricher

    class Store:
        def __init__(self):
            self.rows = []

        async def set_pool_reserves(self, address, r1, r2, rnd):
            self.rows.append((address, r1, r2, rnd))
            return True

    book = PoolBook()
    idle = Pool(addr(1), PROTOCOL_TINYMAN_V2, 1, USDC, ALGO, 50, 60, 100)
    busy = Pool(addr(2), PROTOCOL_TINYMAN_V2, 1, X, ALGO, 50, 60, 198)
    book.add(idle)
    book.add(busy)
    follower = SimpleNamespace(pools=book, round=200, live=False)
    store = Store()
    e = Enricher(store, None, None, follower=follower)
    copy = Pool(idle.address, idle.protocol_id, idle.app_id, idle.asset_a, idle.asset_b,
                idle.reserve_a, idle.reserve_b, idle.round)
    assert not await e.reserves(copy, 1, 2)            # not live: left alone
    follower.live = True
    assert not await e.reserves(busy, 1, 2)            # swapped 2 rounds ago
    assert not await e.reserves(copy, 50, 60)          # nothing changed
    assert await e.reserves(copy, 1, 2)
    assert (idle.reserve_a, idle.reserve_b, idle.round) == (1, 2, 200)
    assert store.rows == [(addr(1), 1, 2, 200)] and e.done["reserves"] == 1
    assert (busy.reserve_a, busy.round) == (50, 198)


async def test_reserves_are_read_then_pools_once_the_follower_is_live():
    from adx.market.enrich import Enricher

    class Store:
        pools_asked = 0

        def __init__(self):
            self.held = {}

        async def assets_needing_info(self, limit, skip=()):
            return []

        async def assets_needing_reserve(self, limit, stale_after, now, skip=()):
            return [(a, r) for a, r in ((X, addr(7)), (Y, addr(6)))
                    if a not in self.held and a not in skip]

        async def set_reserve_amount(self, asset, amount, now):
            self.held[asset] = amount

        async def pools_needing_info(self, *a):
            self.pools_asked += 1
            return []

    class Algod:
        money_reads = 0

        async def asset_holding(self, address, asset):
            if asset == Y:
                raise RuntimeError("timed out")
            return 123

        async def money(self):
            self.money_reads += 1
            return 9_800_000_000 * 10**6

    follower = SimpleNamespace(pools=PoolBook(), round=1, live=False)
    e = Enricher(Store(), Algod(), None, pace=0, follower=follower)
    # Reserves don't wait for the follower; a failed read waits an hour.
    assert await e.step() == 2 and e.store.held == {X: 123} and e.store.pools_asked == 0
    assert e.algo_money == 9_800_000_000 * 10**6 and e.done["failed"] == 1
    assert await e.step() == 0 and e.store.pools_asked == 0 and e.waiting()
    follower.live = True
    assert await e.step() == 0 and e.store.pools_asked == 1 and not e.waiting()
    assert e.algod.money_reads == 1    # once an hour


async def test_the_enrichers_usage_today_outlives_a_restart():
    from adx.chain.algod import Algod, BudgetExhausted, Usage
    from adx.market.enrich import Enricher

    class Store:
        def __init__(self):
            self.rows = {}

        async def usage(self, day):
            return {s: v for (d, s), v in self.rows.items() if d == day}

        async def save_usage(self, day, source, requests, nbytes):
            self.rows[day, source] = (requests, nbytes)

    store = Store()
    clients = [Algod("https://example.test", usage=Usage(100)) for _ in range(2)]
    e = Enricher(store, *clients)
    e.algod.usage.requests, e.indexer.usage.requests = 99, 7
    await e.save_usage()
    # A restart: new clients, a fresh day's cap, unless the stored use comes back.
    again = Enricher(store, *(Algod("https://example.test", usage=Usage(100))
                              for _ in range(2)))
    await again.load_usage()
    assert (again.algod.usage.requests, again.indexer.usage.requests) == (99, 7)
    again.algod.usage.add(0)
    with pytest.raises(BudgetExhausted):
        again.algod.usage.check()
    for c in (*clients, again.algod, again.indexer):
        await c.close()


# -- against the database ----------------------------------------------------

async def test_the_database_reads_behind_the_api(store, tmp_path):
    from tests.test_store import ROUNDS, follow

    ing = await follow(store, tmp_path)
    t1 = await store.block_ts(ROUNDS[-1])
    ticks = await store._pool.fetch("SELECT * FROM ticks WHERE units IS NOT NULL")
    assert ticks and all(t["lockup"] is not None for t in ticks)
    asset = max(ticks, key=lambda t: t["units"])["asset"]

    rows = await store.candle_rows(asset, 60, t1 - 3600, t1 + 60)
    assert rows and rows[-1]["units"] > 0 and rows[-1]["lockup"] > 0
    stats = await store.window_stats(t1 + 60)
    assert stats[asset]["n1h"] > 0 and stats[asset]["v1d"] > 0
    assert all(stats[asset][k] >= 0 for k in ("b1d", "s1d", "b7d", "s7d"))
    assert stats[asset]["b7d"] + stats[asset]["s7d"] <= stats[asset]["v7d"] + 1e-9

    # Swaps, paged by offset (newest first) and by value.
    first = await store.swaps_page(limit=3)
    rest = await store.swaps_page(limit=1000, after=first[-1]["txn_offset"])
    every = await store.swaps_page(limit=1000)
    assert [s["txn_offset"] for s in first + rest] == [s["txn_offset"] for s in every]
    assert len(every) == (await store.stats())["swaps"]
    mine = await store.swaps_page(asset=asset, limit=1000)
    assert mine and all(asset in (s["asset_in"], s["asset_out"]) for s in mine)
    big = await store.swaps_page(limit=5, by_value=True)
    assert [s["usd"] for s in big] == sorted((s["usd"] for s in big), reverse=True)

    # What the enricher fills in.
    todo = await store.assets_needing_info(1000)
    assert todo and all(not read for _, read, _ in todo)
    skip = todo[0][0]
    assert skip not in [a for a, _, _ in await store.assets_needing_info(1000, [skip])]
    await store.set_asset_info(skip, {"manager": addr(1), "reserve": None, "freeze": None,
                                      "clawback": None}, ROUNDS[0], t1)
    ex = (await store.asset_extras([skip]))[skip]
    assert (ex["roles_read"], ex["manager"], ex["created_ts"]) == (True, addr(1), t1)
    assert ex["reserve_amount"] is None
    # Reserve holdings: only assets with a reserve set, again a day after their read.
    assert skip not in [a for a, _ in await store.assets_needing_reserve(1000, 86400, t1)]
    await store.set_asset_info(skip, {"manager": None, "reserve": addr(2), "freeze": None,
                                      "clawback": None}, None, None)
    assert (skip, addr(2)) in await store.assets_needing_reserve(1000, 86400, t1)
    assert skip not in [a for a, _ in await store.assets_needing_reserve(1000, 86400, t1, [skip])]
    await store.set_reserve_amount(skip, 10**19, t1)
    assert (await store.asset_extras([skip]))[skip]["reserve_amount"] == 10**19
    assert skip not in [a for a, _ in await store.assets_needing_reserve(1000, 86400, t1)]
    assert skip in [a for a, _ in await store.assets_needing_reserve(1000, 86400, t1 + 86401)]
    # A week's lines: 4-hour buckets of the hourly closes, oldest first.
    lines = await store.sparks(t1 - 7 * 86400, 4 * 3600)
    assert asset in lines and all(b % (4 * 3600) == 0 for b, _ in lines[asset])
    assert [b for b, _ in lines[asset]] == sorted({b for b, _ in lines[asset]})
    pools = await store.pools_needing_info(1000, 86400, t1)
    assert pools and all(token is None for _, token in pools)
    p = pools[0][0]
    await store.set_pool_info(p.address, 77, 10**18, 3000, t1 - 5, t1)
    assert p.address not in [q.address for q, _ in await store.pools_needing_info(1000, 86400, t1)]
    pe = (await store.pool_extras())[p.address]
    assert (pe["token_id"], pe["token_supply"], pe["fee_ppm"], pe["created_ts"]) == (
        77, 10**18, 3000, t1 - 5)
    # A day later it's due again, traded since or not.
    assert p.address in [q.address for q, _ in
                         await store.pools_needing_info(1000, 86400, t1 + 86401)]
    # Reserves from its state move it forward only.
    assert not await store.set_pool_reserves(p.address, 1, 2, p.round - 1)
    assert await store.set_pool_reserves(p.address, 1, 2, ROUNDS[-1] + 5)
    (q,) = [q for q in await store.load_pools() if q.address == p.address]
    assert (q.reserve_a, q.reserve_b, q.round) == (1, 2, ROUNDS[-1] + 5)

    # The API on top of it.
    app = create_app(settings())
    app.state.ingest = ing
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        for path, url in (
                ("/assets/{asset_id}/candles",
                 f"/assets/{asset}/candles?interval=60&start={t1 - 600}&end={t1 + 60}"),
                ("/assets/{asset_id}/history",
                 f"/assets/{asset}/history?interval=300&start={t1 - 600}&end={t1 + 60}"),
                ("/swaps", f"/swaps?asset_id={asset}"), ("/pools", "/pools"),
                ("/assets/list", "/assets/list"), ("/assets", f"/assets?asset_ids={skip}")):
            r = await c.get("/api" + url)
            assert r.status_code == 200, (url, r.text)
            fits(path, r.json())
            assert r.json(), url


async def test_a_restart_keeps_reserves_read_from_an_idle_pools_state(store, tmp_path):
    from adx.ingest import Ingest
    from tests.test_store import ROUNDS, FakeAlgod, follow

    # A fixture round 18 h after the others: the rebuild's window holds it alone.
    later = 67569814
    await follow(store, tmp_path, ROUNDS + [later])
    idle = await store._pool.fetchval(
        "SELECT pool FROM swaps GROUP BY pool HAVING max(round) <= $1 ORDER BY pool LIMIT 1",
        ROUNDS[-1])
    assert idle, "a pool that swapped before the window only"
    # The enricher read it drained, in the window, with no swap of it there.
    assert await store.set_pool_reserves(idle, 11, 22, later)
    again = Ingest(FakeAlgod(), tmp_path, 0, store=store)
    again.assets.load_rows(await store.load_assets())
    assert await again.rebuild(later)
    p = again.pools.pools[idle]
    assert (p.reserve_a, p.reserve_b, p.round) == (11, 22, later)


async def test_ticks_update_fills_units_and_lockup_only(store, tmp_path):
    from adx.backfill import derive_ticks
    from tests.test_store import ROUNDS, follow

    await follow(store, tmp_path)
    q = "SELECT * FROM ticks ORDER BY round, asset"
    live = [dict(r) for r in await store._pool.fetch(q)]
    await store._pool.execute("UPDATE ticks SET units = NULL, lockup = NULL")
    assert await derive_ticks(store, ROUNDS[0], ROUNDS[-1], fill=True) == len(live)
    filled = [dict(r) for r in await store._pool.fetch(q)]
    assert len(filled) == len(live)
    for a, b in zip(filled, live):
        # The rest as it was, the units the follower's.
        assert {k: v for k, v in a.items() if k != "lockup"} == \
            {k: v for k, v in b.items() if k != "lockup"}
        # The fill starts with every stored pool at its reserves before its
        # first stored swap; the follower of these few rounds knew a pool
        # only once it traded. Once every pool has, they agree.
        assert a["lockup"] >= b["lockup"]
        if a["round"] == ROUNDS[-1]:
            assert a["lockup"] == pytest.approx(b["lockup"])
    assert any(a["lockup"] > b["lockup"] for a, b in zip(filled, live))
    # Again: nothing left to fill.
    assert await derive_ticks(store, ROUNDS[0], ROUNDS[-1], fill=True) == 0


def test_stamm_pool_state_is_its_deepest_tier_and_its_tier_sums():
    from adx.decode.swap import PROTOCOL_STAMM_V1, PROTOCOL_STAMM_V2
    from adx.market.enrich import pool_state_reserves

    # The v2 ALGO/HOG pool's globals on 12-13 (tiers 0 and 4 empty).
    hog = 3178895177
    state = {"aa": ALGO, "ab": hog, "xa": 54931371191, "xb": 23448216584,
             "t0_la": 3797658085, "t0_ra": 0, "t0_rb": 0,
             "t1_la": 3797658087, "t1_lp": 4981083733188445, "t1_ra": 41397736483, "t1_rb": 17666368744,
             "t2_la": 3797658089, "t2_lp": 1268534854848773, "t2_ra": 10537037316, "t2_rb": 4505839949,
             "t3_la": 3797658091, "t3_lp": 359742996640512, "t3_ra": 2996597392, "t3_rb": 1276007891,
             "t4_la": 3797658093, "t4_ra": 0, "t4_rb": 0}
    assert pool_state_info(PROTOCOL_STAMM_V2, state) == (3797658087, 4981083733188445, 1000)
    # No tier holds anything: the first tier's token, the pool not gone.
    empty = {k: (0 if k.endswith(("_ra", "_rb", "_lp")) else v) for k, v in state.items()}
    assert pool_state_info(PROTOCOL_STAMM_V2, empty) == (3797658085, 0, 300)
    assert pool_state_info(PROTOCOL_STAMM_V1, {"aa": ALGO, "ab": hog}) is None
    assert pool_state_info(PROTOCOL_STAMM_V1, {"tp_la": 9, "tp_ra": 5, "tp_lp": 2}) == (9, 2, 0)

    p = Pool(addr(1), PROTOCOL_STAMM_V2, 3797658062, hog, ALGO)    # asset_a: the higher id
    assert pool_state_reserves(p, state) == (23448216584, 54931371191)
    assert pool_state_reserves(p, {**state, "ab": USDC}) is None
    assert pool_state_reserves(p, {"aa": ALGO, "ab": hog}) is None


async def test_a_made_up_parameter_gets_the_cached_answer(monkeypatch):
    made = []
    put = TTLCache.put
    monkeypatch.setattr(TTLCache, "put", lambda self, k, v: (made.append(k), put(self, k, v))[1])
    async with client(market()) as c:
        async def fresh(url) -> bool:
            n = len(made)
            assert (await c.get("/api" + url)).status_code == 200
            return len(made) > n
        assert await fresh("/assets/list?limit=2&offset=1")
        # The same question, whatever is added to it and in any order.
        for i in range(5):
            assert not await fresh(f"/assets/list?limit=2&offset=1&x={i}")
        assert not await fresh("/assets/list?offset=1&limit=2")
        # Another question is another answer.
        assert await fresh("/assets/list?limit=1&offset=1")
        assert await fresh("/assets/list?limit=2&offset=1&denominating_asset_id=31566704")
