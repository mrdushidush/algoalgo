"""A pair's candles (one asset priced in another) from the two assets'
finer candles: exact where the maths allows, no wicks nobody traded."""

import pytest

from adx.market.assets import ALGO
from adx.market.pairs import pair_candles, read_pair
from tests.test_candles import FOLKS, T0, put, tick

BTC, ETH = 386192725, 386195940


def row(t: int, o: float, h: float, lo: float, c: float, vol: float = 0.0, swaps: int = 1) -> dict:
    """A finer candle as Store.candle_rows gives it (only the ALGO columns matter)."""
    return {"t": t, "open_algo": o, "high_algo": h, "low_algo": lo, "close_algo": c,
            "vol_algo": vol, "swaps": swaps}


def flat(t: int, p: float) -> dict:
    return row(t, p, p, p, p)


def ohlc(c: dict) -> tuple:
    return (c["o"], c["h"], c["l"], c["c"])


def test_algo_in_btc_is_exact_one_over_btc():
    # ALGO is 1 in ALGO, so ALGO/BTC is 1 / (BTC in ALGO): high from BTC's low.
    algo = [flat(0, 1.0), flat(60, 1.0)]
    btc = [row(0, 400_000, 420_000, 380_000, 410_000), row(60, 410_000, 410_000, 400_000, 400_000)]
    a, b = pair_candles(algo, btc, 60, 0)
    assert ohlc(a) == pytest.approx((1 / 400_000, 1 / 380_000, 1 / 420_000, 1 / 410_000))
    # Opens at the close before.
    assert ohlc(b) == pytest.approx((1 / 410_000, 1 / 400_000, 1 / 410_000, 1 / 400_000))


def test_a_side_that_held_still_makes_the_wicks_exact():
    # ETH traded in minute 1, BTC didn't: BTC held at its close.
    eth = [row(0, 10_000, 10_000, 10_000, 10_000), row(60, 10_000, 11_000, 9_000, 10_500)]
    btc = [row(0, 400_000, 400_000, 400_000, 400_000)]
    _, m = pair_candles(eth, btc, 60, 0)
    assert ohlc(m) == pytest.approx((0.025, 11_000 / 400_000, 9_000 / 400_000, 10_500 / 400_000))
    # BTC traded, ETH held: the pair's high is at BTC's low.
    eth = [flat(0, 10_000)]
    btc = [flat(0, 400_000), row(60, 400_000, 500_000, 250_000, 400_000)]
    _, m = pair_candles(eth, btc, 60, 0)
    assert ohlc(m) == pytest.approx((0.025, 0.04, 0.02, 0.025))


def test_both_moving_together_draw_no_wick():
    # A crash: both fall 20% and come back to close 10% down. The pair barely moves.
    eth = [flat(0, 10_000), row(60, 10_000, 10_000, 8_000, 9_000)]
    btc = [flat(0, 400_000), row(60, 400_000, 400_000, 320_000, 360_000)]
    _, m = pair_candles(eth, btc, 60, 0)
    assert ohlc(m) == pytest.approx((0.025, 0.025, 0.025, 0.025))


def test_finer_candles_roll_up_and_value_the_volume_in_the_quote():
    # 5m from 1m: 0.025 -> 0.03 (ETH up) -> 0.02 (BTC up) -> 0.0275.
    eth = [flat(0, 10_000), row(60, 10_000, 12_000, 10_000, 12_000, vol=24_000, swaps=2),
           row(180, 12_000, 12_000, 11_000, 11_000, vol=11_000, swaps=1)]
    btc = [flat(0, 400_000), row(120, 400_000, 600_000, 400_000, 600_000),
           row(180, 600_000, 600_000, 400_000, 400_000)]
    (c,) = pair_candles(eth, btc, 300, 0)
    assert c["t"] == 0
    assert ohlc(c) == pytest.approx((0.025, 0.03, 0.02, 0.0275))
    # Volume: 24k ALGO at 400k = 0.06 BTC; 11k ALGO at 400k (its minute's close) = 0.0275.
    assert c["v"] == pytest.approx(0.06 + 0.0275) and c["n"] == 3 + 1   # flat() counts a swap


def test_the_price_going_in_opens_the_first_candle_and_before_start_is_left_out():
    eth = [flat(-60, 10_000), row(60, 11_000, 11_000, 11_000, 11_000)]
    btc = [flat(-60, 400_000)]
    (c,) = pair_candles(eth, btc, 60, 0)
    assert c["t"] == 60 and c["o"] == pytest.approx(0.025) and c["c"] == pytest.approx(0.0275)
    # Before the quote has any price there's nothing to divide by.
    assert pair_candles([flat(0, 1.0)], [flat(60, 5.0)], 60, 0)[0]["t"] == 60
    assert pair_candles([flat(0, 1.0)], [], 60, 0) == []


async def test_a_pair_read_from_stored_ticks(store):
    # FOLKS: Ⱥ20 then Ⱥ22 (tick() stores algo = 10 × usd); ALGO 1.
    await put(store, 1, T0 + 1, tick(2.0), tick(0.1, asset=ALGO))
    await put(store, 2, T0 + 70, tick(2.2), tick(0.1, asset=ALGO))
    rows = await read_pair(store, ALGO, FOLKS, 300, T0, T0 + 600)
    assert [ohlc(c) for c in rows] == [pytest.approx((1 / 20, 1 / 20, 1 / 22, 1 / 22))]
    # FOLKS in ALGO (the other way) as the plain ALGO candles say.
    (c,) = await read_pair(store, FOLKS, ALGO, 300, T0, T0 + 600)
    assert ohlc(c) == pytest.approx((20.0, 22.0, 20.0, 22.0))
