"""Trades from swaps (routes, splits, arbitrage cycles, repeats), prices from
reserves, and the live market's per-block event, on real fixture blocks."""

from pathlib import Path

import pytest

from adx.chain.block import unpack_block
from adx.decode import swaps_in_block
from adx.decode.swap import PROTOCOL_PACT, PROTOCOL_PACT_STABLE, PROTOCOL_TINYMAN_V2, Swap
from adx.market.assets import ALGO, USDC, Asset, AssetBook
from adx.market.live import LiveMarket, assemble, collapse, swap_usd, tier
from adx.market.pools import PoolBook
from adx.market.prices import Prices

BLOCKS = Path(__file__).parent / "fixtures" / "blocks"
FOLKS, XALGO = 3203964481, 1134696561


def swaps(rnd: int) -> list[Swap]:
    return swaps_in_block(unpack_block((BLOCKS / f"{rnd}.msgpack").read_bytes()))


def test_hops_in_one_group_are_one_routed_trade():
    # URKF45CZ's two Tinyman hops were the end of a loop whose first two
    # legs went through STAMM pools: one trade, an arbitrage cycle.
    hog = 3178895177
    other, t = assemble(swaps(67546961))
    assert other.trader.startswith("CLPBRZXE") and other.path == [hog, ALGO]
    assert t.path == [ALGO, hog, FOLKS, XALGO, ALGO]
    assert (t.amount_in, t.amount_out) == (19845110, 19896106)
    assert t.venues == {"LiquiHog", "Tinyman"}
    assert t.via == 2588332081


def test_a_route_back_to_its_start_is_an_arbitrage_cycle():
    trades = assemble(swaps(67546989))
    cycles = [t for t in trades if t.asset_in == t.asset_out]
    assert [t.trader[:8] for t in cycles] == ["6BMUISAJ", "FUCKSHIT"]
    a = cycles[0]
    assert a.path == [ALGO, 2663780228, FOLKS, XALGO, ALGO]
    assert a.amount_out - a.amount_in == 13414  # +0.013414 ALGO
    # Same trader, same group, but no cycle: a plain 3-hop route.
    assert [ALGO, 3032713424, FOLKS, XALGO] in [t.path for t in trades]


def test_identical_trades_in_a_block_collapse_into_one_row():
    rows = collapse(assemble(swaps(67546979)))
    assert len(rows) == 1
    (r,) = rows
    assert r.count == 9 and r.path == [ALGO, USDC]
    assert r.venues == {"Pact", "Tinyman"}
    assert r.amount_in == 214000000 + 7 * 440532400 + 532643719


def test_split_legs_add_up():
    def leg(pool, a_in, a_out, offset):
        return Swap(round=1, timestamp=0, offset=offset, group="g", top_index=0,
                    protocol_id=PROTOCOL_TINYMAN_V2, pool=pool, app_id=1, trader="T",
                    executor=None, via_app=None, asset_in=ALGO, amount_in=a_in,
                    asset_out=USDC, amount_out=a_out)
    (t,) = assemble([leg("p1", 100, 10, 1), leg("p2", 50, 5, 2)])
    assert (t.amount_in, t.amount_out, t.path) == (150, 15, [ALGO, USDC])


def test_tiers():
    assert [tier(x) for x in (None, 1, 10, 999, 1000, 5000, 1e6)] == [0, 0, 1, 2, 3, 4, 4]


class _NoAlgod:
    async def asset(self, _):
        raise AssertionError("no reads in tests")


def book(tmp_path, *assets: Asset) -> AssetBook:
    b = AssetBook(_NoAlgod(), tmp_path / "assets.json")
    for a in assets:
        b._assets[a.id] = a
    return b


def test_prices_algo_usd_is_algo_weighted_and_stableswaps_are_skipped(tmp_path):
    assets = book(tmp_path, Asset(USDC, "USDC", "USDC", 6), Asset(FOLKS, "FOLKS", "F", 6))
    pools = PoolBook()
    pools.seed("deep", PROTOCOL_TINYMAN_V2, 1, {ALGO: 900_000 * 10**6, USDC: 90_000 * 10**6})
    pools.seed("thin", PROTOCOL_PACT, 2, {ALGO: 100_000 * 10**6, USDC: 10_100 * 10**6})
    pools.seed("stable", PROTOCOL_PACT_STABLE, 3, {ALGO: 50_000 * 10**6, USDC: 99_000 * 10**6})
    pools.seed("folks", PROTOCOL_TINYMAN_V2, 1, {FOLKS: 1_000 * 10**6, ALGO: 24_000 * 10**6})
    # 20% off the others: out of ALGO/USD (adx.market.prices.MAX_USD_POOL_SPREAD).
    pools.seed("off", PROTOCOL_PACT, 4, {ALGO: 100_000 * 10**6, USDC: 12_000 * 10**6})
    p = Prices(pools, lambda a: assets.get(a).decimals)
    p.refresh()
    assert p.algo_usd == pytest.approx((0.1 * 900_000 + 0.101 * 100_000) / 1_000_000)
    f = p.price(FOLKS)
    assert f.algo == pytest.approx(24.0)
    assert f.usd == pytest.approx(24.0 * p.algo_usd)
    assert f.depth_algo == pytest.approx(24_000)


def test_usdt_is_priced_from_its_pools_and_never_moves_algo_usd(tmp_path):
    from adx.market.assets import USDT

    assets = book(tmp_path, Asset(USDC, "USDC", "USDC", 6), Asset(USDT, "USDt", "USDt", 6))
    pools = PoolBook()
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_500_000 * 10**6, USDC: 850_000 * 10**6})
    # 12-04: the USDt/ALGO pool put ALGO at $0.123, the USDC/USDt one USDt at $0.83.
    pools.seed("usdt", PROTOCOL_TINYMAN_V2, 1, {ALGO: 24_063 * 10**6, USDT: 2_957 * 10**6})
    pools.seed("usdc-usdt", PROTOCOL_TINYMAN_V2, 1, {USDC: 6_317 * 10**6, USDT: 7_613 * 10**6})
    p = Prices(pools, lambda a: assets.get(a).decimals)
    p.refresh()
    assert p.algo_usd == pytest.approx(0.1)
    usdt = p.price(USDT)
    assert usdt.usd == pytest.approx(6_317 / 7_613)   # its deepest pool: 63k ALGO of USDC
    assert usdt.depth_algo == pytest.approx(63_170)


def test_market_block_event(tmp_path):
    sw = swaps(67546989)
    ids = {a for s in sw for a in (s.asset_in, s.asset_out)}
    assets = book(tmp_path, *(Asset(i, f"A{i}", f"A{i}", 6) for i in ids if i != ALGO),
                  Asset(USDC, "USDC", "USDC", 6))
    pools = PoolBook()
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
    for s in sw:
        pools.update(s)
    prices = Prices(pools, lambda a: assets.get(a).decimals)
    prices.refresh()
    m = LiveMarket(assets, prices)
    ev = m.on_block(67546989, 1796326000, 50, sw)
    # 16 Tinyman V2 and Pact swaps, 6BMUISAJ's sale on Tinyman V1.1, and
    # URKF45CZ's two hops through Pact's concentrated pools (ALGO for FOLKS).
    assert ev["t"] == "block" and ev["swaps"] == 19
    sides = [r["side"] for r in ev["trades"]]
    assert sides.count("arb") == 2
    arb = next(r for r in ev["trades"] if r["side"] == "arb")
    assert arb["profit"] == pytest.approx(0.013414)
    assert ev["totals"]["swaps"] == 19 and ev["totals"]["arbs"] == 2
    # Arbitrage traders count as bots from then on.
    assert m.is_bot(arb["trader"])
    snap = m.snapshot()
    assert snap["round"] == 67546989 and len(snap["trades"]) == len(ev["trades"])


def test_donations_count_only_in_algo_or_listed_assets(tmp_path):
    from adx.decode.events import Event

    SCAM, LISTED = 4242, 9999
    assets = book(tmp_path, Asset(USDC, "USDC", "USDC", 6, listed=True),
                  Asset(SCAM, "USDC", "Claim airdrop: x.xyz", 6),
                  Asset(LISTED, "GOOD", "Good", 6, listed=True))
    pools = PoolBook()
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
    prices = Prices(pools, lambda a: assets.get(a).decimals)
    prices.refresh()
    assert assets.vouched(ALGO) and assets.vouched(LISTED) and not assets.vouched(SCAM)
    assert not assets.vouched(123)          # never seen
    m = LiveMarket(assets, prices)
    gift = lambda i, asset: Event("donation", 1, 1796326000, i, "", "S" * 58,  # noqa: E731
                                  asset=asset, amount=5 * 10**6, to="D" * 58)
    ev = m.on_block(1, 1796326000, 3, [], [gift(1, ALGO), gift(2, SCAM), gift(3, LISTED)])
    assert sorted(r["asset"] for r in ev["events"] if r["kind"] == "donation") == [ALGO, LISTED]


# -- thin pools can't set prices or values (roast 12-10) -----------------------

GOBTC = 386192725


def _prices(tmp_path, decimals: dict[int, int], pools: dict[str, dict[int, int]]) -> Prices:
    assets = book(tmp_path, *(Asset(a, str(a), str(a), d) for a, d in decimals.items()))
    pb = PoolBook()
    pb.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
    for name, reserves in pools.items():
        pb.seed(name, PROTOCOL_TINYMAN_V2, 1, reserves)
    p = Prices(pb, lambda a: assets.get(a).decimals)
    p.refresh()
    return p


def test_a_pool_against_a_thin_token_is_only_as_deep_as_that_token(tmp_path):
    # 12-10 live: HOG was priced at 2.4317 ALGO, confidence 0.99, off a HOG/AETF
    # pool (44,383 HOG : 3,387.8 AETF), with AETF itself resting on ~14.7 ALGO.
    # HOG's ALGO pool (5,390 ALGO, mid 2.4846) is its real price.
    HOG, AETF = 3178895177, 3581842047
    pools = {"hog": {HOG: 2_169_360_000, ALGO: 5_390 * 10**6},
             "aetf": {AETF: 461_400, ALGO: 14_700_000},
             "hog-aetf": {HOG: 44_383 * 10**6, AETF: 3_387_800_000}}
    for order in ([AETF, HOG], [HOG, AETF]):
        p = _prices(tmp_path, {USDC: 6, HOG: 6, AETF: 6}, pools)
        got = {a: p.price(a) for a in order}
        assert got[HOG].algo == pytest.approx(5_390 / 2_169.36)
        assert got[HOG].depth_algo == pytest.approx(5_390)
        # AETF is priced by the HOG it pools with, backed by HOG's own depth.
        assert got[AETF].depth_algo == pytest.approx(5_390)


def test_prices_dont_depend_on_which_asset_is_asked_first(tmp_path):
    # 1 ALGO : 1 J, and 1e9 J : 1 satoshi of goBTC. Asked first, goBTC used to
    # come out at 1e17 ALGO (J's pool unpriced while goBTC's guard was on).
    J = 3_999_000_001
    pools = {"btc": {GOBTC: 10 * 10**8, ALGO: 4_500_000 * 10**6},
             "j": {J: 1, ALGO: 10**6},
             "j-btc": {J: 10**9, GOBTC: 1}}
    for order in ([GOBTC, J], [J, GOBTC]):
        p = _prices(tmp_path, {USDC: 6, GOBTC: 8, J: 0}, pools)
        got = {a: p.price(a) for a in order}
        assert got[GOBTC].algo == pytest.approx(450_000)
        assert got[GOBTC].depth_algo == pytest.approx(4_500_000)
        assert got[J].algo == pytest.approx(1.0)


def test_an_idle_pool_prices_only_what_no_traded_pool_reaches(tmp_path):
    # 12-09 17:30: AETF/HAY (idle since 12-08 13:56, 23.2k ALGO of HAY) put AETF
    # at 35.1 ALGO; its traded HOG pool said 33.8. fUSDC, priced through AETF,
    # was 4% high with it.
    HAY, AETF, HOG, FUSDC, Q = 3_999_000_011, 3581842047, 3178895177, 971384592, 3_999_000_012
    now = 1_796_500_000
    assets = book(tmp_path, *(Asset(a, str(a), str(a), 6)
                              for a in (USDC, HAY, AETF, HOG, FUSDC, Q)))

    def prices(hay_side: int, idle_for: int, timed: bool = True) -> Prices:
        pb = PoolBook()
        pb.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
        pb.seed("hay", PROTOCOL_TINYMAN_V2, 1, {HAY: 200_000_000 * 10**6, ALGO: 100_000_000 * 10**6})
        pb.seed("aetf-hay", PROTOCOL_PACT, 2, {AETF: hay_side * 10 // 702, HAY: hay_side})
        pb.seed("hog", PROTOCOL_TINYMAN_V2, 1, {HOG: 6_000 * 10**6, ALGO: 13_800 * 10**6})
        pb.seed("hog-aetf", PROTOCOL_PACT, 2, {HOG: 4_000 * 10**6, AETF: 272_189_349})
        pb.seed("fusdc-aetf", PROTOCOL_PACT, 2, {FUSDC: 1_000 * 10**6, AETF: 400 * 10**6})
        pb.seed("q", PROTOCOL_TINYMAN_V2, 1, {Q: 1_000 * 10**6, ALGO: 2_000 * 10**6})
        for p in pb.pools.values():
            p.swap_ts = now - 60
        pb.pools["aetf-hay"].swap_ts = now - idle_for
        pb.pools["q"].swap_ts = now - idle_for
        p = Prices(pb, lambda a: assets.get(a).decimals)
        p.refresh(now if timed else None)
        return p

    # Traded an hour ago: the deepest pool prices, as ever.
    p = prices(46_400 * 10**6, idle_for=3_600)
    assert p.price(AETF).algo == pytest.approx(35.1, rel=1e-3)
    assert p.price(AETF).depth_algo == pytest.approx(23_200)
    # Idle for two days: AETF from the traded HOG pool, and fUSDC through it.
    p = prices(46_400 * 10**6, idle_for=2 * 86_400)
    assert p.price(AETF).algo == pytest.approx(33.8, rel=1e-6)
    assert p.price(AETF).depth_algo == pytest.approx(9_200)
    assert p.price(FUSDC).algo == pytest.approx(0.4 * 33.8, rel=1e-6)
    # Nothing traded reaches Q: its idle pool still prices it, at its own depth.
    assert p.price(Q).algo == pytest.approx(2.0)
    assert p.price(Q).depth_algo == pytest.approx(2_000)
    # Over 1/STALE_FACTOR times deeper than the traded path, idle still wins.
    p = prices(46_400 * 10**8, idle_for=2 * 86_400)
    assert p.price(AETF).algo == pytest.approx(35.1, rel=1e-3)
    # Never given a block time, no pool is idle.
    p = prices(46_400 * 10**6, idle_for=2 * 86_400, timed=False)
    assert p.price(AETF).algo == pytest.approx(35.1, rel=1e-3)


def test_a_swap_dates_a_pool_and_a_read_of_its_reserves_does_not():
    pb = PoolBook()
    s = Swap(round=10, timestamp=1_796_400_000, offset=1, group="", top_index=0,
             protocol_id=PROTOCOL_TINYMAN_V2, pool="P", app_id=1, trader="T", executor=None,
             via_app=None, asset_in=ALGO, amount_in=5, asset_out=USDC, amount_out=1,
             reserves={ALGO: 1_000, USDC: 100})
    p = pb.update(s)
    assert (p.round, p.swap_ts) == (10, 1_796_400_000)
    pb.seed("P", PROTOCOL_TINYMAN_V2, 1, {ALGO: 2_000, USDC: 200}, 20)   # the enricher's read
    assert (p.reserve(ALGO), p.round, p.swap_ts) == (2_000, 20, 1_796_400_000)


def test_a_swap_is_valued_by_its_deepest_leg_and_never_above_that_depth(tmp_path):
    J, K = 3_999_000_001, 3_999_000_002
    p = _prices(tmp_path, {USDC: 6, GOBTC: 8, J: 0, K: 0}, {
        "btc": {GOBTC: 10 * 10**8, ALGO: 4_500_000 * 10**6},
        "j": {J: 10, ALGO: 10 * 10**6},          # J = 1 ALGO, 10 ALGO deep
        "k": {K: 5, ALGO: 5 * 10**6},            # K = 1 ALGO, 5 ALGO deep
        "j-btc": {J: 2 * 10**9, GOBTC: 1}})

    def swap(a_in, n_in, a_out, n_out):
        return Swap(round=1, timestamp=0, offset=1, group="", top_index=0,
                    protocol_id=PROTOCOL_TINYMAN_V2, pool="x", app_id=1, trader="T",
                    executor=None, via_app=None, asset_in=a_in, amount_in=n_in,
                    asset_out=a_out, amount_out=n_out)

    au = p.algo_usd
    # 1e9 J for 1 satoshi: worth the satoshi (was $200M at J's price).
    assert swap_usd(p, swap(J, 10**9, GOBTC, 1)) == pytest.approx(450_000 * 1e-8 * au)
    # Two thin tokens: at most the 10 ALGO behind the deeper one.
    assert swap_usd(p, swap(J, 10**9, K, 10**9)) == pytest.approx(10 * au)
    # ALGO and USDC are never capped; USDC first.
    assert swap_usd(p, swap(ALGO, 10**12, USDC, 123 * 10**6)) == pytest.approx(123)
    assert swap_usd(p, swap(ALGO, 5_000_000 * 10**6, GOBTC, 10 * 10**8)) == \
        pytest.approx(5_000_000 * au)


def test_a_stopped_follower_is_not_live():
    from types import SimpleNamespace

    from adx.ingest import Ingest

    ing = SimpleNamespace(tip=100, round=100, live=True, last_ts=1_000)
    ok = Ingest.status(ing, now=1_005)
    assert (ok["live"], ok["lag"], ok["age"]) == (True, 0, 5)
    # No block for 100 s (Nodely down, a failing round, a crash): tip and
    # round stand still, but the age shows it.
    stuck = Ingest.status(ing, now=1_100)
    assert (stuck["live"], stuck["lag"], stuck["age"]) == (False, 35, 100)
    ing.last_ts = 0
    assert Ingest.status(ing, now=1_100)["live"] is False      # no block yet


def test_an_asset_whose_decimals_are_a_guess_has_no_price(tmp_path):
    x, y = 424242, 434343
    assets = book(tmp_path, Asset(USDC, "USDC", "USDC", 6),
                  Asset(x, f"#{x}", f"ASA {x}", 0, provisional=True),   # its read failed
                  Asset(y, "Y", "Y", 6))
    pools = PoolBook()
    pools.seed("usd", PROTOCOL_TINYMAN_V2, 1, {ALGO: 900_000 * 10**6, USDC: 90_000 * 10**6})
    pools.seed("x", PROTOCOL_TINYMAN_V2, 1, {ALGO: 5_000 * 10**6, x: 2_000 * 10**8})
    pools.seed("xy", PROTOCOL_TINYMAN_V2, 1, {x: 1_000 * 10**8, y: 3_000 * 10**6})
    p = Prices(pools, lambda a: assets.get(a).decimals, assets.decimals_known)
    p.refresh()
    # At 0 decimals it would cost 1e-8 of its price; it and what rests on it go unpriced.
    assert p.price(x) is None and p.price(y) is None
    assert p.value_usd(((x, 10**8), (y, 10**6))) is None
    # The read retried: priced from the next block on.
    assets._assets[x] = Asset(x, "X", "X", 8)
    p.refresh()
    assert p.price(x).algo == pytest.approx(2.5)
    assert p.price(y).algo == pytest.approx(2.5 / 3)
    # On Tinyman's list, a failed read still has the list's decimals.
    assets._assets[x] = Asset(x, "X", "X", 8, listed=True, provisional=True)
    assert assets.decimals_known(x)


# -- routes that split, and changes against an hour ago (new users, 12-23) -----

def _hop(offset, a_in, amount_in, a_out, amount_out):
    return Swap(round=1, timestamp=0, offset=offset, group="g", top_index=0,
                protocol_id=PROTOCOL_TINYMAN_V2, pool=f"p{offset}", app_id=1, trader="T",
                executor=None, via_app=None, asset_in=a_in, amount_in=amount_in,
                asset_out=a_out, amount_out=amount_out)


def test_a_route_whose_last_hop_is_split_is_one_trade():
    # The second leg used to be a trade of its own, and the first one showed
    # the whole input against its part of the output.
    (t,) = assemble([_hop(1, USDC, 1000, ALGO, 10_000), _hop(2, ALGO, 6_000, FOLKS, 240),
                     _hop(3, ALGO, 4_000, FOLKS, 160)])
    assert (t.path, t.amount_in, t.amount_out) == ([USDC, ALGO, FOLKS], 1000, 400)


def test_a_hop_that_takes_part_counts_that_part_of_the_input():
    t, rest = assemble([_hop(1, USDC, 1000, ALGO, 10_000), _hop(2, ALGO, 6_000, FOLKS, 240),
                        _hop(3, ALGO, 4_000, XALGO, 3_700)])
    assert (t.path, t.amount_in, t.amount_out) == ([USDC, ALGO, FOLKS], 600, 240)
    assert (rest.path, rest.amount_in) == ([ALGO, XALGO], 4_000)
    # A fee taken on the way isn't a part going elsewhere.
    (t,) = assemble([_hop(1, USDC, 1000, ALGO, 10_000), _hop(2, ALGO, 9_900, FOLKS, 400)])
    assert t.amount_in == 1000


def test_a_swap_of_more_than_the_hop_made_is_another_trade():
    a, b = assemble([_hop(1, USDC, 1000, ALGO, 10_000), _hop(2, ALGO, 16_000, FOLKS, 640)])
    assert (a.path, b.path) == ([USDC, ALGO], [ALGO, FOLKS])
    assert (a.amount_in, b.amount_out) == (1000, 640)


def _folks_market(tmp_path):
    assets = book(tmp_path, Asset(USDC, "USDC", "USDC", 6), Asset(FOLKS, "FOLKS", "F", 6))
    pools = PoolBook()
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
    prices = Prices(pools, lambda a: assets.get(a).decimals)

    def at(algo):
        pools.seed("folks", PROTOCOL_TINYMAN_V2, 1, {FOLKS: 1_000 * 10**6, ALGO: algo * 10**6})
        prices.refresh()
    return LiveMarket(assets, prices), at


def _c1h(m):
    return m.stats[FOLKS].summary(m._minute)["c1h"]


def test_a_quiet_coins_change_is_against_its_price_before_the_hour(tmp_path):
    ts = 1796326020
    m, at = _folks_market(tmp_path)
    buy = lambda i: _hop(i, ALGO, 10**6, 77, 10**6)  # noqa: E731
    # DENOM_ASSETS never go quiet, so follow another coin.
    m.assets._assets[77] = Asset(77, "Q", "Quiet", 6)

    def price(algo):
        m.prices.pools.seed("q", PROTOCOL_TINYMAN_V2, 1, {77: 10**9, ALGO: algo * 10**6})
        m.prices.refresh()

    def change():
        return m.stats[77].summary(m._minute)["c1h"]

    at(24_000)
    price(2_000)
    m.on_block(1, ts, 1, [buy(1)])
    for i in range(1, 90):                      # an hour and a half without a trade
        m.on_block(1 + i, ts + 60 * i, 1, [])
    assert 77 not in m.stats and m.closes[77][1] == pytest.approx(0.2)
    # It wakes up 10% lower, then recovers 5%: down over the hour, not up.
    price(1_800)
    m.on_block(100, ts + 5400, 1, [buy(2)])
    assert change() == pytest.approx(-0.1)
    price(1_890)
    m.on_block(101, ts + 5460, 1, [buy(3)])
    assert change() == pytest.approx(-0.055)
    assert 77 not in m.closes


def test_a_rebuild_knows_the_prices_before_its_first_block(tmp_path):
    ts = 1796326020
    m, at = _folks_market(tmp_path)
    at(24_000)
    m.seed(ts)
    at(21_600)
    m.on_block(1, ts, 1, [_hop(1, ALGO, 10**6, FOLKS, 40_000)])
    assert _c1h(m) is not None
    m.on_block(2, ts + 3600, 1, [])
    assert _c1h(m) == pytest.approx(0)          # the hour starts at the first block now
    m2, at = _folks_market(tmp_path)
    at(24_000)
    m2.seed(ts)
    at(21_600)
    m2.on_block(1, ts + 3590, 1, [_hop(1, ALGO, 10**6, FOLKS, 40_000)])
    assert _c1h(m2) == pytest.approx(-0.1)


def test_the_dollar_coins_page_has_its_numbers(tmp_path):
    # USDC's page read "no trades in the last hour" beside its own trades.
    m, at = _folks_market(tmp_path)
    at(24_000)
    ev = m.on_block(1, 1796326020, 1, [_hop(1, USDC, 25 * 10**6, ALGO, 250 * 10**6)])
    for assets in (ev["assets"], m.snapshot()["assets"]):
        u = assets[USDC]
        assert (u["p"], u["n"], u["v"], u["s"]) == (1.0, 1, 25.0, 25.0)
        assert u["d"] is None           # no pool sets a dollar's price
