"""Decoders against real mainnet blocks saved in tests/fixtures/blocks."""

from pathlib import Path

import pytest
from algosdk.logic import get_application_address

from adx.chain.block import as_bytes, unpack_block, walk
from adx.decode import swaps_in_block
from adx.decode.swap import PROTOCOL_PACT, PROTOCOL_TINYMAN_V1_1, PROTOCOL_TINYMAN_V2, vestige_row
from adx.decode.tinyman_v1 import fixed_output_in

BLOCKS = Path(__file__).parent / "fixtures" / "blocks"
USDC, FOLKS, XALGO, USDT = 31566704, 3203964481, 1134696561, 312769
ALGO, HOG = 0, 3178895177
V1_ALGO_USDC = "FPOU46NB"


def load(rnd: int) -> dict:
    return unpack_block((BLOCKS / f"{rnd}.msgpack").read_bytes())


def test_counter_matches_previous_block_and_vestige_offsets():
    prev, blk = load(67474110), load(67474111)
    refs = list(walk(blk))
    # Worked back from the block's own tc, the counter starts where the
    # previous block's tc ended, and ends on this block's tc.
    assert refs[0].counter == prev["block"]["tc"] + 1
    assert refs[-1].counter == blk["block"]["tc"]
    # Vestige's /swaps gave these two USDC/ALGO swaps offsets 3789653134
    # and 3789653138 (sampled 2026-12-03).
    offsets = [s.offset for s in swaps_in_block(blk) if s.via_app is None]
    assert offsets == [3789653134, 3789653138]


def test_tinyman_fixed_input_amounts_and_reserves_from_logs_and_delta():
    s = swaps_in_block(load(67474111))[0]
    assert s.protocol_id == PROTOCOL_TINYMAN_V2
    assert s.trader.startswith("Q6WW3COZ")
    assert (s.asset_in, s.amount_in) == (USDC, 43164456)
    assert (s.asset_out, s.amount_out) == (0, 533485029)
    assert s.reserves == {USDC: 696492231089, 0: 8638764598784}
    assert s.executor is None and s.via_app is None


def test_vestige_row_matches_their_swap():
    s = swaps_in_block(load(67474111))[0]
    # Vestige's /swaps row for this swap, verbatim (2026-12-03). The trader
    # paid USDC and got ALGO: Vestige's deltas are the pool's side.
    vestige = {
        "type": 0, "network_id": 0, "protocol_id": 2,
        "asset_1_id": 31566704, "asset_2_id": 0,
        "offset": 3789653134, "block": 67474111, "timestamp": 1796122970,
        "group": "P0NeSdePw1VVckVwjWVuIWRF38eAvmlXqA0zr/XPUdM=",
        "address": "Q6WW3COZ5CIBLXF3F6ULOW3DTV3APR32FTSGGIXCSFIJRSDNFSU2P6PBP4",
        "asset_1_delta": 43.164456, "asset_2_delta": -533.485029,
        "asset_1_delta_value": 532.304071, "asset_2_delta_value": 533.485029,
    }
    # Value in ALGO of 1 USDC that reproduces their asset_1_delta_value.
    row = vestige_row(s, {USDC: 6, 0: 6}, {USDC: 532.304071 / 43.164456, 0: 1.0})
    for k, v in vestige.items():
        assert row[k] == pytest.approx(v), k


def test_tinyman_fixed_output_nets_out_the_change():
    swaps = swaps_in_block(load(67546989))
    s = swaps[0]
    assert s.trader.startswith("6BMUISAJ")
    assert (s.asset_in, s.amount_in) == (0, 19789032)
    assert (s.asset_out, s.amount_out) == (27165954, 119996016165)


def test_inner_tinyman_swap_credits_the_top_level_sender():
    everything = swaps_in_block(load(67546961))
    swaps = [s for s in everything if s.protocol_id == PROTOCOL_TINYMAN_V2]
    assert len(swaps) == 2
    for s in swaps:
        assert s.via_app == 2588332081
        assert s.trader.startswith("URKF45CZ")
    assert (swaps[0].asset_in, swaps[0].asset_out) == (FOLKS, XALGO)
    assert (swaps[1].asset_in, swaps[1].asset_out) == (XALGO, 0)
    assert swaps[0].offset < swaps[1].offset
    # Its first two legs went through STAMM pools: the whole loop, in order.
    loop = [(s.asset_in, s.asset_out) for s in everything if s.trader.startswith("URKF45CZ")]
    assert loop == [(ALGO, HOG), (HOG, FOLKS), (FOLKS, XALGO), (XALGO, ALGO)]


def test_pact_top_level_swap():
    s = [x for x in swaps_in_block(load(67546979)) if x.protocol_id == PROTOCOL_PACT][0]
    assert s.app_id == 1073557308
    assert (s.asset_in, s.amount_in) == (0, 214000000)
    assert (s.asset_out, s.amount_out) == (USDC, 21088659)
    assert s.reserves == {0: 248468731035, USDC: 24537942334}


def test_pact_inner_swap_through_a_router():
    s = [x for x in swaps_in_block(load(67546986)) if x.app_id == 1116363704][0]
    assert s.protocol_id == PROTOCOL_PACT
    assert s.via_app == 1123472996
    assert s.executor is not None and s.executor.startswith("XMYOSBDR")
    assert (s.asset_in, s.amount_in) == (971381860, 128385687)
    assert (s.asset_out, s.amount_out) == (971384592, 11749123)


def v1_swaps(rnd: int):
    return [s for s in swaps_in_block(load(rnd)) if s.protocol_id == PROTOCOL_TINYMAN_V1_1]


def test_tinyman_v1_swap_credits_the_trader_not_the_pool():
    # The pool's logicsig sends the app call; the trader sends the input.
    # Vestige's protocol-1 rows for this block: offsets 3798391210 and
    # 3798392047, USDt 1.392874 -> USDC 1.152393 (sampled 2026-12-04).
    a, b = v1_swaps(67569814)
    assert (a.offset, b.offset) == (3798391210, 3798392047)
    assert a.trader.startswith("6BMUISAJ") and a.pool.startswith("I37JDCOJ")
    assert (a.asset_in, a.amount_in, a.asset_out, a.amount_out) == (USDT, 1392874, USDC, 1152393)
    assert a.reserves == {USDC: 6316649646, USDT: 7613292010}
    assert a.executor is None and a.via_app is None and a.app_id == 552635992


def test_tinyman_v1_fixed_input_counts_the_output_credited_as_excess():
    # Q6WW3COZ asked for 25.878757 USDC; the swap made 25.913515 and V1.1
    # credited the rest as excess. Vestige: 25.913515, the pool's change.
    s = v1_swaps(67569814)[1]
    assert s.pool.startswith(V1_ALGO_USDC) and s.trader.startswith("Q6WW3COZ")
    assert (s.asset_in, s.amount_in) == (0, 250000000)
    assert (s.asset_out, s.amount_out) == (USDC, 25913515)
    assert s.reserves == {USDC: 44092164003, 0: 424351934296}


def test_tinyman_v1_fixed_output_nets_out_the_excess_input():
    # 25.971074 USDC sent for exactly 250 ALGO; the pool's USDC reserve
    # grew 25.947651 since its previous swap (checked on the 12-04 sample).
    (s,) = v1_swaps(67569887)
    assert (s.asset_in, s.amount_in) == (USDC, 25947651)
    assert (s.asset_out, s.amount_out) == (0, 250000000)


def test_tinyman_v1_fixed_output_formula_is_clamped_on_drained_pools():
    # 12-04, pool QBWLSOYF with 1 microALGO left: the formula says the
    # whole token reserve, the trader sent 4694585545 (= the pool's change).
    assert fixed_output_in(15183178595221, 1, 1510959894) > 4694585545


HOGSWAP_ROUTER = 3687031461     # its app address sends the router's deposits


def stamm_swaps(rnd: int):
    from adx.decode.swap import STAMM_PROTOCOLS
    return [s for s in swaps_in_block(load(rnd)) if s.protocol_id in STAMM_PROTOCOLS]


def test_stamm_top_level_swap_amounts_from_transfers_reserves_from_the_sums():
    # ARBHOGQW paid ALGO into the v2 ALGO/HOG pool and called swap (tier 1)
    # itself; the pool's log says the same 27131424 in, 11690019 out.
    (s,) = stamm_swaps(67821245)
    assert s.app_id == 3797658062 and s.trader.startswith("ARBHOGQW")
    assert s.executor is None and s.via_app is None
    assert (s.asset_in, s.amount_in) == (ALGO, 27131424)
    assert (s.asset_out, s.amount_out) == (HOG, 11690019)
    # xa / xb: all of the pool's tiers (here only tier 1 moved).
    assert s.reserves == {ALGO: 53632458888, HOG: 23133534215}


def test_stamm_swaps_through_the_hogswap_router_credit_its_user():
    # J5ZLE6SU sold HOG for USDC through HogSwap: part on a first-generation
    # pool, part on a second-generation one split over three tiers. The
    # router's mint into the ALGO/HOG pool in the same block is no trade.
    a, b = stamm_swaps(67825623)
    for s in (a, b):
        assert s.via_app == HOGSWAP_ROUTER and s.trader.startswith("J5ZLE6SU")
        assert s.executor == get_application_address(HOGSWAP_ROUTER)
        assert (s.asset_in, s.asset_out) == (HOG, USDC)
    assert (a.app_id, a.amount_in, a.amount_out) == (3544789279, 474975, 105441)
    assert a.reserves == {USDC: 9281134, HOG: 42193937}
    assert (b.app_id, b.amount_in, b.amount_out) == (3797541975, 12349616, 2708028)


def test_stamm_mints_and_burns_are_not_swaps():
    # 67820003: the router burns ALGO/HOG LP tokens for both assets.
    assert stamm_swaps(67820003) == []
    assert all(s.app_id != 3797658062 for s in stamm_swaps(67825623))


def test_stamm_amounts_match_the_pools_own_swap_logs():
    # The second generation logs each tier's leg: (tier, a->b, in, out, ...).
    from adx.decode import stamm
    checked = 0
    for rnd in (67821245, 67825623):
        for ref in walk(load(rnd)):
            s = stamm.decode(ref, rnd, 0)
            legs = [as_bytes(x) for x in ref.dt.get("lg") or []] if s else []
            legs = [x for x in legs if x[:2] == b"\x01S" and len(x) == 50]
            if not legs:
                continue
            f = [[int.from_bytes(x[2 + 8 * i:10 + 8 * i], "big") for i in range(6)] for x in legs]
            assert (s.amount_in, s.amount_out) == (sum(x[2] for x in f), sum(x[3] for x in f))
            checked += 1
    assert checked == 2
