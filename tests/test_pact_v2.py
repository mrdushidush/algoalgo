"""Pact's second-generation pools: the decoder (adx.decode.pact_v2), the
concentrated-liquidity math and the registry (adx.market.pact_v2)."""

import copy
from pathlib import Path

import pytest
from algosdk.logic import get_application_address

import adx.pipeline as pipeline
from adx.chain.block import as_bytes, unpack_block, walk
from adx.decode import swaps_in_block
from adx.decode.pact_v2 import VAULT_APP
from adx.decode.swap import PACT_V2_PROTOCOLS, PROTOCOL_PACT_CL, PROTOCOL_PACT_WEIGHTED, Swap
from adx.market.assets import ALGO, USDC, AssetBook
from adx.market.pact_v2 import (CREATOR, FLIP, RETRY_AFTER, SCALE, PactV2Apps, cl_holdings,
                                cl_price, even_reserves, sqrt_at, weighted_reserves)
from adx.market.pools import PactApps, PoolBook
from adx.market.prices import Prices

BLOCKS = Path(__file__).parent / "fixtures" / "blocks"
STRANGER = get_application_address(4_242_424_242)
WEIGHTED_ALGO_USDC = 3662410374
CL_ALGO_USDC = 3772825346      # tick spacing 10
CL_ALGO_USDC_60 = 3762241535   # tick spacing 60
ROUTER = 3805586834            # an arbitrage app: a weighted leg, then a concentrated one

# A real deposit into CL_ALGO_USDC_60 (round 66627139, PositionMinted):
# liquidity over local ticks [390, 402) of the flipped domain, and what it took.
MINT_L, MINT_A, MINT_B, MINT_LO, MINT_HI = 12_592_104_074, 479_792_700, 92_510_701, 390, 402


def block(rnd: int) -> dict:
    return unpack_block((BLOCKS / f"{rnd}.msgpack").read_bytes())


def v2_swaps(blk: dict) -> list[Swap]:
    return [s for s in swaps_in_block(blk) if s.protocol_id in PACT_V2_PROTOCOLS]


# -- decoding ---------------------------------------------------------------

def test_both_kinds_decode_from_the_pool_event_and_the_vault_booking():
    direct, weighted, routed, other = v2_swaps(block(67935002))
    assert (direct.protocol_id, direct.app_id, direct.via_app) == (
        PROTOCOL_PACT_CL, CL_ALGO_USDC, None)
    assert (direct.asset_in, direct.amount_in, direct.asset_out, direct.amount_out) == (
        ALGO, 154_000_000, USDC, 14_507_142)
    assert direct.pool == get_application_address(CL_ALGO_USDC)
    # The vault booked the input net of the protocol's fee; the event says
    # what the pool ended at.
    assert direct.raw["net_in"] == 153_980_750 and direct.raw["protocol_fee"] == 19_250
    assert direct.raw["net_in"] + direct.raw["protocol_fee"] == direct.amount_in
    assert direct.raw["tick"] == FLIP + 2362
    assert cl_price(direct.raw["price"], direct.raw["tick"]) == pytest.approx(0.094224, rel=1e-5)
    assert direct.reserves == {}    # the registry's to work out

    # An arbitrage app's two legs: weighted ALGO -> USDC, concentrated back.
    assert (weighted.protocol_id, weighted.app_id, weighted.via_app) == (
        PROTOCOL_PACT_WEIGHTED, WEIGHTED_ALGO_USDC, ROUTER)
    assert (weighted.amount_in, weighted.amount_out) == (71_798_390, 6_771_110)
    assert (weighted.raw["reserve_a"], weighted.raw["reserve_b"]) == (542_674_306_354,
                                                                      51_356_251_184)
    assert (routed.protocol_id, routed.via_app, routed.asset_in, routed.amount_in) == (
        PROTOCOL_PACT_CL, ROUTER, USDC, weighted.amount_out)
    assert routed.amount_out == 71_816_675 and routed.executor == weighted.executor
    assert other.app_id == CL_ALGO_USDC_60 and other.raw["tick"] == FLIP + 393


def test_every_fixture_swap_and_no_deposit():
    counts = {int(f.stem): len(v2_swaps(unpack_block(f.read_bytes())))
              for f in BLOCKS.glob("*.msgpack")}
    assert counts[66627139] == 0      # a deposit (PositionMinted) into CL_ALGO_USDC_60
    assert sum(counts.values()) == 52
    assert counts[67569814] == 22 and counts[67900334] == 15


def _vault_logs(blk: dict):
    """Each vault booking's log list in a block, to forge."""
    for ref in walk(blk):
        if ref.txn.get("apid") == VAULT_APP and ref.dt.get("lg"):
            yield ref.stxn["dt"]


@pytest.mark.parametrize("forge", ["no booking", "another pool", "another payout"])
def test_without_the_vaults_booking_of_the_same_trade_no_swap(forge):
    blk = copy.deepcopy(block(67935002))
    for dt in _vault_logs(blk):
        log = as_bytes(dt["lg"][0])
        if forge == "no booking":
            dt["lg"] = []
        elif forge == "another pool":
            dt["lg"] = [log[:4] + (4_242_424_242).to_bytes(8, "big") + log[12:]]
        else:
            out = int.from_bytes(log[36:44], "big") + 1
            dt["lg"] = [log[:36] + out.to_bytes(8, "big") + log[44:]]
    assert v2_swaps(blk) == []
    assert len(swaps_in_block(blk)) == len(swaps_in_block(block(67935002))) - 4


# -- concentrated-liquidity math -------------------------------------------

def mint_boxes() -> dict[int, bytes]:
    """The deposit's liquidity, as the pool's tick boxes would hold it."""
    boxes: dict[int, bytearray] = {}
    for t in range(MINT_LO, MINT_HI):
        data = boxes.setdefault(FLIP + t // 100, bytearray(1000))
        data[10 * (t % 100):10 * (t % 100) + 10] = MINT_L.to_bytes(10, "big")
    return {k: bytes(v) for k, v in boxes.items()}


def mint_state() -> tuple[int, int]:
    """(current tick, price) where the deposit took what it took: its USDC
    puts the price at s_lower + b / L; the ALGO it took is then the check."""
    s = MINT_B / MINT_L + sqrt_at(MINT_HI, 60)
    tick = next(t for t in range(MINT_LO, MINT_HI) if sqrt_at(t + 1, 60) < s <= sqrt_at(t, 60))
    return FLIP + tick, round(s * SCALE)


def test_holdings_of_a_real_deposit():
    tick, price = mint_state()
    a, b = cl_holdings(60, tick, price, mint_boxes())
    assert b == pytest.approx(MINT_B, abs=2)
    assert a == pytest.approx(MINT_A, abs=10)   # the pool rounds deposits up
    assert cl_price(price, tick) == pytest.approx(0.0941, rel=1e-3)   # USDC per ALGO, then


def test_ranges_away_from_the_price_hold_one_side():
    boxes = mint_boxes()
    # The price above the whole range (in the domain's terms): all USDC
    # (y = L (s_u - s_l) over the range); below it: all ALGO.
    above = FLIP + MINT_LO - 5
    a, b = cl_holdings(60, above, round(sqrt_at(MINT_LO - 5, 60) * SCALE), boxes)
    span = MINT_L * (sqrt_at(MINT_LO, 60) - sqrt_at(MINT_HI, 60))
    assert a == 0 and b == pytest.approx(span)
    below = FLIP + MINT_HI + 5
    a, b = cl_holdings(60, below, round(sqrt_at(MINT_HI + 5, 60) * SCALE), boxes)
    all_a = MINT_L * (1 / sqrt_at(MINT_HI, 60) - 1 / sqrt_at(MINT_LO, 60))
    assert b == 0 and a == pytest.approx(all_a)
    # The same liquidity in the normal domain (b per a >= 1) while the price
    # sits in the flipped one: a range above the price, all a.
    normal = {k - FLIP: v for k, v in boxes.items()}
    a, b = cl_holdings(60, FLIP + 10, round(sqrt_at(10, 60) * SCALE), normal)
    assert b == 0 and a == pytest.approx(span)


def test_prices_in_both_domains():
    assert cl_price(round(0.3 * SCALE), FLIP + 5) == pytest.approx(0.09)        # b per a
    assert cl_price(round(0.5 * SCALE), 5) == pytest.approx(4.0)               # a per b = 0.25
    assert cl_price(0, FLIP) == 0


def test_reserves_of_the_even_pool_with_the_same_price_and_value():
    assert even_reserves(1000, 0.25) == (2000, 500)
    assert even_reserves(0, 1.0) is None and even_reserves(10, 0) is None
    # 50/50: a weighted pool's own counters.
    assert weighted_reserves(800, 200, 5000) == (800, 200)
    # 80/20: spot (200 / 0.2) / (800 / 0.8) = 1, value 800 * 1 + 200 = 1000.
    assert weighted_reserves(800, 200, 8000) == (500, 500)


# -- the registry ----------------------------------------------------------

class V2Algod:
    def __init__(self, apps: dict[int, dict], boxes: dict[int, dict[bytes, bytes]] | None = None,
                 fail: bool = False):
        self.apps, self.boxes, self.fail = apps, boxes or {}, fail
        self.reads = self.box_reads = 0

    async def application(self, app_id):
        self.reads += 1
        return self.apps.get(app_id)

    async def box_names(self, app_id):
        if self.fail:
            raise OSError("refused")
        return list(self.boxes.get(app_id, {}))

    async def box(self, app_id, name):
        self.box_reads += 1
        return self.boxes[app_id][name]

    async def asset(self, aid):
        return {"params": {"unit-name": "USDC" if aid == USDC else f"A{aid}",
                           "name": "x", "decimals": 6, "total": 10**15}}


def weighted_app(creator=CREATOR, a=ALGO, b=USDC, weight_a=5000) -> dict:
    return {"creator": creator, "global": {"asset_a": a, "asset_b": b, "weight_a": weight_a,
                                           "reserve_a": 1, "reserve_b": 1, "lp_asset": 7}}


def cl_app(creator=CREATOR, a=ALGO, b=USDC, spacing=60, tick=0, price=0) -> dict:
    return {"creator": creator, "global": {"a": a, "b": b, "tick_spacing": spacing,
                                           "current_tick": tick, "current_price": price}}


def swap(protocol_id, app_id, asset_in, amount_in, asset_out, amount_out, **raw) -> Swap:
    return Swap(round=1, timestamp=1, offset=1, group="", top_index=0, protocol_id=protocol_id,
                pool=get_application_address(app_id), app_id=app_id, trader="T",
                executor=None, via_app=None, asset_in=asset_in, amount_in=amount_in,
                asset_out=asset_out, amount_out=amount_out, raw=raw)


async def test_a_weighted_pool_the_factory_made_gets_its_own_counters():
    algod = V2Algod({WEIGHTED_ALGO_USDC: weighted_app()})
    reg = PactV2Apps(algod, background=False)
    for _ in range(2):
        s = swap(PROTOCOL_PACT_WEIGHTED, WEIGHTED_ALGO_USDC, ALGO, 10, USDC, 1,
                 reserve_a=542_674_306_354, reserve_b=51_356_251_184)
        assert await reg.accept(s)
        assert s.order == (ALGO, USDC)
        assert s.reserves == {ALGO: 542_674_306_354, USDC: 51_356_251_184}
    assert algod.reads == 1


@pytest.mark.parametrize("app", [weighted_app(STRANGER), weighted_app(b=31337),
                                 cl_app(), {"creator": CREATOR, "global": {"x": 1}}, None])
async def test_a_look_alike_or_another_pair_or_kind_is_not_a_swap(app):
    reg = PactV2Apps(V2Algod({WEIGHTED_ALGO_USDC: app}), background=False)
    s = swap(PROTOCOL_PACT_WEIGHTED, WEIGHTED_ALGO_USDC, ALGO, 10, USDC, 1,
             reserve_a=100, reserve_b=10)
    assert not await reg.accept(s)


async def test_a_concentrated_pool_is_valued_at_its_holdings_and_moved_by_its_swaps():
    tick, price = mint_state()
    names = {(k).to_bytes(8, "big"): v for k, v in mint_boxes().items()}
    names[b"l" + bytes(8)] = b"\x00" * 16   # an LP share box: not liquidity
    algod = V2Algod({CL_ALGO_USDC_60: cl_app(tick=tick, price=price)}, {CL_ALGO_USDC_60: names})
    reg = PactV2Apps(algod, background=False)

    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 1_000_000, USDC, 94_000,
             net_in=999_000, out_fee=0, price=price, tick=tick)
    assert await reg.accept(s)
    assert algod.box_reads == 2          # the two tick boxes
    held_a, held_b = MINT_A + 999_000, MINT_B - 94_000
    p = cl_price(price, tick)
    value = held_a * p + held_b
    ra, rb = s.reserves[ALGO], s.reserves[USDC]
    assert rb == pytest.approx(value / 2, abs=50) and rb / ra == pytest.approx(p, rel=1e-6)

    # Within the holdings' lifetime the next swap moves them, no reads.
    s2 = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, USDC, 50_000, ALGO, 500_000,
              net_in=49_950, out_fee=1_000, price=price, tick=tick)
    assert await reg.accept(s2)
    assert algod.box_reads == 2 and algod.reads == 2   # one at registration, one for holdings
    value2 = (held_a - 501_000) * p + held_b + 49_950
    assert s2.reserves[USDC] == pytest.approx(value2 / 2, abs=50)


async def test_a_swap_that_overdraws_the_holdings_gets_none_and_a_read(monkeypatch):
    tick, price = mint_state()
    names = {(k).to_bytes(8, "big"): v for k, v in mint_boxes().items()}
    algod = V2Algod({CL_ALGO_USDC_60: cl_app(tick=tick, price=price)}, {CL_ALGO_USDC_60: names})
    reg = PactV2Apps(algod, background=False)
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10, USDC, 1, price=price, tick=tick)
    assert await reg.accept(s) and s.reserves and algod.box_reads == 2
    # More USDC out than the deposit left in: read again (made after the
    # swap, so it's valued at what the read found).
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10**12, USDC, MINT_B + 1, price=price,
             tick=tick)
    assert await reg.accept(s) and algod.box_reads == 4
    assert s.reserves[USDC] == pytest.approx((MINT_A * cl_price(price, tick) + MINT_B) / 2, abs=50)
    # In the background, the swap itself gets none.
    reg = PactV2Apps(algod)
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10, USDC, 1, price=price, tick=tick)
    await reg.accept(s)
    await reg.settle()
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10**12, USDC, MINT_B + 1, price=price,
             tick=tick)
    assert await reg.accept(s) and s.reserves == {}
    await reg.settle()
    assert (await reg.pool(CL_ALGO_USDC_60)).held == pytest.approx((MINT_A, MINT_B), abs=10)


async def test_holdings_not_read_leave_a_swap_without_reserves(monkeypatch):
    algod = V2Algod({CL_ALGO_USDC_60: cl_app()}, fail=True)
    reg = PactV2Apps(algod, background=False)
    now = 1000.0
    monkeypatch.setattr("adx.market.pact_v2.time.monotonic", lambda: now)
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10, USDC, 1, price=round(0.3 * SCALE),
             tick=FLIP)
    assert await reg.accept(s) and s.reserves == {}
    pool = await reg.pool(CL_ALGO_USDC_60)
    assert pool.held is None and pool.next_read == now + RETRY_AFTER


async def test_holdings_read_in_the_background():
    tick, price = mint_state()
    names = {(k).to_bytes(8, "big"): v for k, v in mint_boxes().items()}
    algod = V2Algod({CL_ALGO_USDC_60: cl_app(tick=tick, price=price)}, {CL_ALGO_USDC_60: names})
    reg = PactV2Apps(algod)
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10, USDC, 1, price=price, tick=tick)
    assert await reg.accept(s) and s.reserves == {}     # not read yet: no reserves
    await reg.settle()
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, ALGO, 10, USDC, 1, price=price, tick=tick)
    assert await reg.accept(s) and s.reserves


# -- the pipeline ----------------------------------------------------------

async def test_the_pipeline_keeps_v2_swaps_only_with_their_registry(monkeypatch):
    monkeypatch.setattr(pipeline, "unpack_block", lambda raw: raw)
    apps = {WEIGHTED_ALGO_USDC: weighted_app(),
            CL_ALGO_USDC: cl_app(spacing=10), CL_ALGO_USDC_60: cl_app()}
    for with_v2 in (False, True):
        algod = V2Algod(apps)
        assets = AssetBook(algod, None)
        pools = PoolBook()
        prices = Prices(pools, lambda a: assets.get(a).decimals if assets.get(a) else 0)
        proc = pipeline.Processor(assets, pools, PactApps(algod), prices,
                                  pact_v2=PactV2Apps(algod, background=False) if with_v2 else None)
        d = await proc.process(67935002, block(67935002))
        mine = [s for s in d.swaps if s.protocol_id in PACT_V2_PROTOCOLS]
        assert len(mine) == (4 if with_v2 else 0)
    p = pools.pools[get_application_address(WEIGHTED_ALGO_USDC)]
    assert {p.asset_a: p.reserve_a, p.asset_b: p.reserve_b} == {ALGO: 542_674_306_354,
                                                                USDC: 51_356_251_184}
    # Its concentrated pools have no tick boxes here: no holdings, so every
    # swap overdraws them, and they get no reserves.
    assert not pools.pools[get_application_address(CL_ALGO_USDC)].reserve_a
    # The weighted pool alone prices ALGO (542k ALGO deep).
    assert prices.algo_usd == pytest.approx(51_356_251_184 / 542_674_306_354)
