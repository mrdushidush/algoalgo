"""Chain events that aren't swaps (adx.decode.events) on synthetic blocks,
and which of them the live market shows."""

import pytest
from algosdk import encoding

from adx.decode.events import (
    LIQUIDATE_SELECTOR, XALGO_APP_ADDRESS, XALGO_ASSET_ID, events_in_block,
)
from adx.decode.swap import PROTOCOL_TINYMAN_V2
from adx.market.assets import ALGO, USDC, Asset, AssetBook
from adx.market.live import LiveMarket
from adx.market.pools import PoolBook
from adx.market.prices import Prices

A, B, C = (bytes([i]) * 32 for i in (1, 2, 3))
ADDR_A, ADDR_B = encoding.encode_address(A), encoding.encode_address(B)
XALGO_KEY = encoding.decode_address(XALGO_APP_ADDRESS)
GENERAL = 971388781


def pay(snd, rcv, amt, grp=None):
    t = {"type": "pay", "snd": snd, "rcv": rcv, "amt": amt}
    if grp:
        t["grp"] = grp
    return {"txn": t}


def axfer(snd, rcv, asset, amt, grp=None):
    t = {"type": "axfer", "snd": snd, "arcv": rcv, "xaid": asset, "aamt": amt}
    if grp:
        t["grp"] = grp
    return {"txn": t}


def call(snd, app, args=(), accounts=(), grp=None, inner=()):
    t = {"type": "appl", "snd": snd, "apid": app, "apaa": list(args),
         "apat": list(accounts)}
    if grp:
        t["grp"] = grp
    st = {"txn": t}
    if inner:
        st["dt"] = {"itx": list(inner)}
    return st


def block(*txns, rnd=100, ts=1_800_000_000):
    return {"block": {"rnd": rnd, "ts": ts, "tc": 1000, "txns": list(txns)}}


def test_a_plain_payment_is_a_transfer():
    (e,) = events_in_block(block(pay(A, B, 50_000 * 10**6)))
    assert (e.kind, e.actor, e.to, e.asset, e.amount) == (
        "transfer", ADDR_A, ADDR_B, ALGO, 50_000 * 10**6
    )
    assert e.round == 100 and e.group == ""


def test_legs_of_an_app_call_are_not_transfers():
    g = b"G" * 32
    blk = block(axfer(A, B, USDC, 10**12, grp=g), call(A, 1002541853, [b"swap"], grp=g))
    assert events_in_block(blk) == []


def test_a_group_of_plain_payments_counts():
    g = b"H" * 32
    evs = events_in_block(block(pay(A, B, 5, grp=g), axfer(A, C, USDC, 7, grp=g)))
    assert [e.kind for e in evs] == ["transfer", "transfer"]


def test_zero_amounts_and_self_payments_are_skipped():
    assert events_in_block(block(axfer(A, A, USDC, 0), pay(A, A, 10**9))) == []


def test_a_liquidation_top_level_and_through_a_contract():
    direct = call(A, GENERAL, [LIQUIDATE_SELECTOR, b"x"], [C])
    via = call(B, 3754110363, [b"liq"], inner=[
        call(B, GENERAL, [LIQUIDATE_SELECTOR], [C]),
    ])
    evs = events_in_block(block(direct, via))
    assert [(e.kind, e.actor, e.extra["via"]) for e in evs] == [
        ("liquidation", ADDR_A, None), ("liquidation", ADDR_B, 3754110363),
    ]
    assert evs[0].extra["loan"] == "General"
    assert evs[0].extra["escrow"] == encoding.encode_address(C)
    # Other calls on the loan app are not liquidations.
    assert events_in_block(block(call(A, GENERAL, [b"\x00\x01\x02\x03"], [C]))) == []


def test_xalgo_mint_and_burn():
    g1, g2 = b"M" * 32, b"N" * 32
    evs = events_in_block(block(
        pay(A, XALGO_KEY, 1_000 * 10**6, grp=g1), call(A, 1134695678, [b"mint"], grp=g1),
        axfer(B, XALGO_KEY, XALGO_ASSET_ID, 500 * 10**6, grp=g2),
        call(B, 1134695678, [b"burn"], grp=g2),
    ))
    assert [(e.kind, e.actor, e.asset, e.amount) for e in evs] == [
        ("mint", ADDR_A, ALGO, 1_000 * 10**6),
        ("burn", ADDR_B, XALGO_ASSET_ID, 500 * 10**6),
    ]


def test_events_follow_execution_order():
    evs = events_in_block(block(
        pay(A, B, 1), call(A, GENERAL, [LIQUIDATE_SELECTOR], [C]), pay(B, A, 2),
    ))
    assert [e.kind for e in evs] == ["transfer", "liquidation", "transfer"]
    assert [e.offset for e in evs] == sorted(e.offset for e in evs)


class _NoAlgod:
    async def asset(self, _):
        raise AssertionError("no reads in tests")


@pytest.fixture
def market(tmp_path):
    assets = AssetBook(_NoAlgod(), tmp_path / "assets.json")
    assets._assets[USDC] = Asset(USDC, "USDC", "USDC", 6)
    pools = PoolBook()
    # ALGO at $0.10.
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 8_600_000 * 10**6, USDC: 860_000 * 10**6})
    prices = Prices(pools, lambda a: assets.get(a).decimals if assets.get(a) else 6)
    prices.refresh()
    return LiveMarket(assets, prices)


def test_the_market_shows_big_transfers_every_liquidation_and_no_dust(market):
    evs = events_in_block(block(
        pay(A, B, 100_000 * 10**6),              # $10,000: shown
        pay(A, C, 1_000 * 10**6),                # $100: too small
        axfer(A, B, 999_999, 10**15),            # no price: never shown
        call(B, GENERAL, [LIQUIDATE_SELECTOR], [C]),
    ))
    ev = market.on_block(100, 1_800_000_000, 4, [], evs)
    kinds = [(r["kind"], r["usd"]) for r in ev["events"]]
    assert kinds == [("transfer", pytest.approx(10_000, rel=1e-3)), ("liquidation", None)]
    big = ev["events"][0]
    assert big["amount"] == pytest.approx(100_000) and big["tier"] == 4
    assert big["to"] == ADDR_B
    assert ev["events"][1]["loan"] == "General"
    assert ev["ev"] == 2
    assert market.snapshot()["events"] == ev["events"]


def test_small_mints_are_dropped(market):
    g = b"M" * 32
    evs = events_in_block(block(
        pay(A, XALGO_KEY, 1_000 * 10**6, grp=g), call(A, 1134695678, grp=g),  # $100
    ))
    assert market.on_block(100, 1_800_000_000, 2, [], evs)["events"] == []


def test_a_lull_lets_one_smaller_transfer_through(market):
    def step(*txns, rnd):
        return market.on_block(rnd, 1_800_000_000 + rnd, len(txns), [],
                               events_in_block(block(*txns, rnd=rnd)))["events"]

    small = (pay(A, B, 15_000 * 10**6), pay(A, C, 12_000 * 10**6))  # $1,500 and $1,200
    # The tape just showed something: a $1.5k transfer stays hidden.
    assert step(pay(A, B, 30_000 * 10**6), rnd=1) != []
    assert step(*small, rnd=2) == []
    assert step(*small, rnd=3) == []
    # Two still blocks: the biggest small transfer fills the next one, alone.
    (r,) = step(*small, rnd=4)
    assert r["kind"] == "transfer" and r["usd"] == pytest.approx(1_500, rel=1e-3)
    # It counts as showing something, so the next lull starts over.
    assert step(*small, rnd=5) == []
    # Nothing under the lull bar, ever.
    assert step(pay(A, B, 9_000 * 10**6), rnd=6) == []
    assert step(pay(A, B, 9_000 * 10**6), rnd=7) == []


# -- donations ----------------------------------------------------------------


def test_a_payment_to_the_donation_address_is_a_donation():
    g = b"G" * 32
    evs = events_in_block(block(
        pay(A, B, 5 * 10**6),                                  # a donation
        pay(A, B, 2 * 10**6, grp=g), call(A, GENERAL, grp=g),  # grouped: still one
        axfer(C, B, USDC, 3 * 10**6),                          # in USDC
        pay(B, B, 10**6),                                      # to itself: no
        call(A, 1, inner=[pay(A, B, 10**6)]),                  # inner: no
    ), donation_to=frozenset({ADDR_B}))
    gifts = [e for e in evs if e.kind == "donation"]
    assert [(e.actor, e.asset, e.amount) for e in gifts] == [
        (ADDR_A, ALGO, 5 * 10**6), (ADDR_A, ALGO, 2 * 10**6),
        (encoding.encode_address(C), USDC, 3 * 10**6),
    ]
    assert not [e for e in evs if e.kind == "transfer" and e.to == ADDR_B]


def test_without_a_donation_address_it_is_a_plain_transfer():
    (e,) = events_in_block(block(pay(A, B, 5 * 10**6)))
    assert e.kind == "transfer"


def test_the_market_shows_every_donation_but_dust(market):
    ev = market.on_block(100, 1_800_000_000, 3, [], events_in_block(block(
        pay(A, B, 5 * 10**6), pay(C, B, 1000),                 # 5 ALGO = $0.50; dust
    ), donation_to=frozenset({ADDR_B})))
    assert [(e["kind"], e["amount"]) for e in ev["events"]] == [("donation", 5.0)]


def test_block_messages_carry_the_denomination_assets(market):
    from adx.market.live import DENOM_ASSETS

    folks = 3203964481
    market.assets._assets[folks] = Asset(folks, "FOLKS", "Folks Finance", 6)
    market.prices._pools.seed("folks", PROTOCOL_TINYMAN_V2, 2,
                              {ALGO: 1_000_000 * 10**6, folks: 40_000 * 10**6})
    market.prices.refresh()
    ev = market.on_block(100, 1_800_000_000, 3, [], [])
    assert set(ev["assets"]) >= {folks}
    assert ev["assets"][folks]["p"] == pytest.approx(2.5)   # 25 ALGO at $0.10
    assert set(ev["assets"]) <= DENOM_ASSETS              # nothing traded: only those
    ev = market.on_block(101, 1_800_000_003, 3, [], [])
    assert folks in ev["assets"]                          # every block, traded or not
