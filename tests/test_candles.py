"""Ticks (each asset's price after a block) and the candles built on them:
the tick maths on its own, then the continuous aggregates in a real
TimescaleDB (see conftest.py)."""

from datetime import UTC, datetime

import pytest

from adx.backfill import derive_ticks
from adx.decode.swap import PROTOCOL_TINYMAN_V2, Swap
from adx.market.assets import ALGO, USDC
from adx.market.pools import PoolBook
from adx.market.prices import Prices
from adx.market.ticks import Tick, block_ticks
from adx.pipeline import BlockData
from tests.test_store import ROUNDS, follow

FOLKS, JUNK, OTHER = 3203964481, 999_999, 888_888


def swap(a_in, n_in, a_out, n_out, reserves=None, rnd=1) -> Swap:
    return Swap(round=rnd, timestamp=0, offset=rnd, group="", top_index=0,
                protocol_id=PROTOCOL_TINYMAN_V2, pool="P", app_id=1, trader="T",
                executor=None, via_app=None, asset_in=a_in, amount_in=n_in,
                asset_out=a_out, amount_out=n_out, reserves=reserves or {})


def test_ticks_price_every_touched_asset_after_the_block_and_count_both_sides():
    pools = PoolBook()
    pools.seed("usdc", PROTOCOL_TINYMAN_V2, 1, {ALGO: 1_000_000 * 10**6, USDC: 100_000 * 10**6})
    pools.seed("folks", PROTOCOL_TINYMAN_V2, 1, {FOLKS: 1_000 * 10**6, ALGO: 24_000 * 10**6})
    prices = Prices(pools, lambda a: 6)
    prices.refresh()                                       # ALGO $0.10, FOLKS 24 ALGO
    swaps = [swap(ALGO, 240 * 10**6, FOLKS, 10**7),        # $24 of FOLKS bought
             swap(FOLKS, 10**7, USDC, 2 * 10**6),          # sold, valued at $2 here
             swap(JUNK, 5, OTHER, 7)]                      # nothing priced: no ticks
    ticks = {t.asset: t for t in block_ticks(swaps, [24.0, 2.0, None], prices)}
    assert set(ticks) == {ALGO, FOLKS, USDC}
    f = ticks[FOLKS]
    assert (f.usd, f.algo, f.depth) == (pytest.approx(2.4), pytest.approx(24.0), pytest.approx(24_000))
    assert (f.swaps, f.vol, f.buy, f.sell) == (2, 26.0, 24.0, 2.0)
    assert f.vol_algo == pytest.approx(260.0)
    a = ticks[ALGO]
    assert (a.usd, a.algo, a.depth, a.swaps, a.sell) == (pytest.approx(0.1), 1.0, None, 1, 24.0)
    assert ticks[USDC].algo == pytest.approx(10.0) and ticks[USDC].depth is None
    assert block_ticks([], [], prices) == []


# -- in the database ---------------------------------------------------------

T0 = int(datetime(2026, 11, 2, 10, 0, tzinfo=UTC).timestamp())   # a Monday, 10:00 UTC


def tick(price: float, vol: float = 10.0, asset: int = FOLKS) -> Tick:
    return Tick(asset=asset, usd=price, algo=price * 10, depth=5_000.0, swaps=1,
                vol=vol, vol_algo=vol * 10, buy=vol, sell=0.0)


async def put(store, rnd: int, ts: int, *ticks: Tick) -> None:
    await store.write([BlockData(rnd, ts, 1, 0, [], [], 0.1, ticks=list(ticks))])


async def test_candles_open_at_the_last_close_and_roll_up(store):
    # Minute 0: 2.0 -> 2.5 -> 2.2; minute 1: nothing; minute 2: 1.8, 2.1.
    await put(store, 1, T0 + 1, tick(2.0))
    await put(store, 2, T0 + 20, tick(2.5))
    await put(store, 3, T0 + 50, tick(2.2), tick(0.1, asset=ALGO))
    await put(store, 4, T0 + 125, tick(1.8))
    await put(store, 5, T0 + 140, tick(2.1, vol=5.0))

    m = await store.candles(FOLKS, 60, T0, T0 + 600)
    assert [(c["t"] - T0, c["o"], c["h"], c["l"], c["c"], c["v"], c["n"]) for c in m] == [
        (0, 2.0, 2.5, 2.0, 2.2, 30.0, 3),
        # Opens where minute 0 closed; its low reaches 1.8.
        (120, 2.2, 2.2, 1.8, 2.1, 15.0, 2),
    ]
    # A window that starts after a candle still opens at that candle's close.
    (later,) = await store.candles(FOLKS, 60, T0 + 60, T0 + 600)
    assert (later["o"], later["h"]) == (2.2, 2.2)
    # In ALGO: prices and volume ×10 in this test.
    assert [c["c"] for c in await store.candles(FOLKS, 60, T0, T0 + 600, in_algo=True)] == [22.0, 21.0]

    (h,) = await store.candles(FOLKS, 3600, T0 - 3600, T0 + 3600)
    assert (h["t"], h["o"], h["h"], h["l"], h["c"], h["v"], h["n"]) == (T0, 2.0, 2.5, 1.8, 2.1, 45.0, 5)
    (d,) = await store.candles(FOLKS, 86400, T0 - 86400 * 3, T0 + 86400)
    assert (d["o"], d["c"], d["n"]) == (2.0, 2.1, 5)
    assert [c["c"] for c in await store.candles(ALGO, 300, T0, T0 + 600)] == [0.1]


async def test_ticks_written_into_materialized_buckets_show_after_a_refresh(store):
    await put(store, 1, T0 + 1, tick(2.0))
    await put(store, 2, T0 + 30, tick(3.0))
    await store.refresh_candles(T0, T0 + 30)
    before = await store.candles(FOLKS, 300, T0, T0 + 600)
    assert [(c["h"], c["c"]) for c in before] == [(3.0, 3.0)]
    # A backfill brings an older round into the same, materialized minute.
    await put(store, 0, T0, tick(4.0))
    await store.refresh_candles(T0, T0)
    for interval in (60, 300, 3600, 86400):
        (c,) = await store.candles(FOLKS, interval, T0 // interval * interval, T0 + 86400)
        assert (c["o"], c["h"], c["l"], c["c"], c["n"]) == (4.0, 4.0, 2.0, 3.0, 3), interval


async def test_the_follower_writes_ticks_once(store, tmp_path):
    ing = await follow(store, tmp_path)
    n = await store._pool.fetchval("SELECT count(*) FROM ticks")
    rounds = await store._pool.fetch("SELECT DISTINCT round FROM ticks ORDER BY 1")
    # The first round comes before any ALGO/USD pool: nothing is priced yet.
    assert n > 10 and [r["round"] for r in rounds] == ROUNDS[1:]
    # A round written again (a retried round, a backfill overlap) adds none.
    data = await ing.proc.process(ROUNDS[-1], (await ing.algod.block(ROUNDS[-1])))
    await store.write([data])
    assert await store._pool.fetchval("SELECT count(*) FROM ticks") == n


async def test_ticks_derived_from_the_database_equal_the_followers(store, tmp_path):
    await follow(store, tmp_path)
    q = "SELECT * FROM ticks ORDER BY round, asset"
    live = [dict(r) for r in await store._pool.fetch(q)]
    await store._pool.execute("TRUNCATE ticks")
    assert await derive_ticks(store, ROUNDS[0], ROUNDS[-1]) == len(live)
    assert [dict(r) for r in await store._pool.fetch(q)] == live
    assert await derive_ticks(store, ROUNDS[0], ROUNDS[-1]) == len(live)  # rewrites: no-ops
    assert await store._pool.fetchval("SELECT count(*) FROM ticks") == len(live)


async def test_heal_puts_back_what_the_current_pricing_says(store, tmp_path):
    await follow(store, tmp_path)
    q = "SELECT * FROM ticks ORDER BY round, asset"
    qs = "SELECT round, txn_offset, usd, algo_usd FROM swaps ORDER BY txn_offset"
    live = [dict(r) for r in await store._pool.fetch(q)]
    before = [dict(r) for r in await store._pool.fetch(qs)]
    # The heal seeds every stored pool from the start (as --update does),
    # where this follower knew a pool only once it traded: it also prices
    # the first round (the follower had no ALGO/USD pool yet), and every
    # USD pool counts toward ALGO/USD from the start. Units don't move.
    n = await derive_ticks(store, ROUNDS[0], ROUNDS[-1], heal=True)
    healed = [dict(r) for r in await store._pool.fetch(q)]
    assert n == len(healed) > len(live)
    units = {(t["round"], t["asset"]): t["units"] for t in healed}
    assert all(units[t["round"], t["asset"]] == t["units"] for t in live)
    values = [dict(r) for r in await store._pool.fetch(qs)]
    assert all(b["usd"] is None for a, b in zip(values, before)
               if a["round"] == ROUNDS[0])
    assert any(a["usd"] for a in values if a["round"] == ROUNDS[0])
    # What an older pricing left: a wrong price, a tick it priced that the
    # current code doesn't, one it missed, a swap valued at $200M.
    gone = live[len(live) // 2]
    await store._pool.execute("UPDATE ticks SET usd = usd * 2 WHERE round = $1", live[0]["round"])
    await store._pool.execute("DELETE FROM ticks WHERE round = $1 AND asset = $2",
                              gone["round"], gone["asset"])
    await store._pool.execute(
        """INSERT INTO ticks (ts, round, asset, usd, algo, swaps, vol, vol_algo, buy, sell)
           VALUES ($1, $2, 424242, 1, 1, 1, 1, 1, 1, 0)""", live[0]["ts"], live[0]["round"])
    await store._pool.execute("UPDATE swaps SET usd = 2e8 WHERE txn_offset = $1",
                              values[0]["txn_offset"])
    assert await derive_ticks(store, ROUNDS[0], ROUNDS[-1], heal=True) == len(healed)
    assert [dict(r) for r in await store._pool.fetch(q)] == healed
    assert [dict(r) for r in await store._pool.fetch(qs)] == values
    # Nothing left to change: no swap is written again.
    rows = [(t["round"], int(t["ts"].timestamp()), _tick(t)) for t in healed]
    span = await store.block_span(ROUNDS[0], ROUNDS[-1])
    swaps = await store.swaps_between(ROUNDS[0], ROUNDS[-1], *span)
    usd = {v["txn_offset"]: (v["usd"], v["algo_usd"]) for v in values}
    assert await store.replace_ticks(ROUNDS[0], ROUNDS[-1], *span, rows,
                                     [(s, *usd[s.offset]) for s in swaps]) == 0
    assert [dict(r) for r in await store._pool.fetch(q)] == healed


def _tick(r) -> Tick:
    return Tick(asset=r["asset"], usd=r["usd"], algo=r["algo"], depth=r["depth"],
                swaps=r["swaps"], vol=r["vol"], vol_algo=r["vol_algo"], buy=r["buy"],
                sell=r["sell"], units=r["units"], lockup=r["lockup"])


def test_intervals_by_name_or_seconds():
    from fastapi import HTTPException

    from adx.api.app import interval_seconds

    assert [interval_seconds(i) for i in ("1m", "5m", "1h", "1d", "300", "86400")] == [
        60, 300, 3600, 86400, 300, 86400]
    for bad in ("15m", "900", "x", ""):
        with pytest.raises(HTTPException):
            interval_seconds(bad)


async def test_replay_takes_the_enrichers_reads_from_their_round(store, tmp_path):
    from adx.backfill import replay

    await follow(store, tmp_path)
    # A pool not swapped in the last round, holding an asset that ticks there.
    row = await store._pool.fetchrow(
        """SELECT p.address, t.asset,
                  CASE WHEN t.asset = p.asset_1 THEN p.reserve_1 ELSE p.reserve_2 END AS res,
                  COALESCE(a.decimals, 6) AS decimals
           FROM pools p JOIN ticks t ON t.round = $2 AND t.asset IN (p.asset_1, p.asset_2)
           LEFT JOIN assets a ON a.id = t.asset   -- ALGO has no row
           WHERE p.round <= $1 AND p.reserve_1 > 0 AND p.reserve_2 > 0
           ORDER BY p.address, t.asset LIMIT 1""", ROUNDS[-2], ROUNDS[-1])
    assert row, "a pool idle before the last round, its asset traded in the last"

    async def lockups():
        out = {}
        async for _, _, _, rows, _ in replay(store, ROUNDS[0], ROUNDS[-1], whole=True):
            out.update({(r, t.asset): t.lockup for r, _, t in rows})
        return out

    before = await lockups()
    # The enricher read it drained (a withdrawal, no swap) just before the last round.
    read_at = ROUNDS[-1] - 1
    assert await store.set_pool_reserves(row["address"], 0, 0, read_at)
    assert [(r, p.address) for r, p in await store.pool_corrections()] == \
        [(read_at, row["address"])]
    after = await lockups()
    key = (ROUNDS[-1], row["asset"])
    assert after[key] == pytest.approx(before[key] - int(row["res"]) / 10 ** row["decimals"])
    assert {k: v for k, v in after.items() if k[0] < read_at} == \
        {k: v for k, v in before.items() if k[0] < read_at}


async def test_replay_counts_a_pool_only_from_the_block_it_was_made_in(store, tmp_path):
    from adx.backfill import replay

    await follow(store, tmp_path)
    # A pool first swapped after the first round, holding an asset that ticks before then.
    row = await store._pool.fetchrow(
        """SELECT p.address, p.first_round, t.asset, t.round, COALESCE(a.decimals, 6) AS decimals
           FROM pools p JOIN ticks t ON t.round >= $1 AND t.round < p.first_round
                                    AND t.asset IN (p.asset_1, p.asset_2)
           LEFT JOIN assets a ON a.id = t.asset   -- ALGO has no row
           WHERE p.first_round > $1
           ORDER BY p.address, t.round, t.asset LIMIT 1""", ROUNDS[0])
    assert row, "a pool first swapped after the first round, its asset traded before"
    made = row["first_round"]
    reserve = (await store.pools_first_state())[row["address"]][1][row["asset"]]
    assert reserve > 0

    async def lockups():
        out = {}
        async for _, _, _, rows, _ in replay(store, ROUNDS[0], ROUNDS[-1], whole=True):
            out.update({(r, t.asset): t.lockup for r, _, t in rows})
        return out

    before = await lockups()        # no LP token known: every pool counts from the start
    assert await store.pool_births(ROUNDS[0]) == {}
    # Its LP token: made in the block of its first swap.
    await store._pool.execute(
        """UPDATE pools SET token_id = (SELECT tc FROM blocks WHERE round = $2)
           WHERE address = $1""", row["address"], made)
    assert await store.pool_births(ROUNDS[0]) == {row["address"]: made}
    after = await lockups()
    key = (row["round"], row["asset"])
    assert after[key] == pytest.approx(before[key] - reserve / 10 ** row["decimals"])
    assert {k: v for k, v in after.items() if k[0] >= made} == \
        {k: v for k, v in before.items() if k[0] >= made}


async def test_the_candle_before_a_window_is_found_near_or_far(store):
    # 40 days, 3 days and an hour before the window: each opens it in turn.
    day = 86400
    await put(store, 1, T0 - 40 * day, tick(1.0))
    await put(store, 5, T0 + 60, tick(3.0))
    await store.refresh_candles(T0 - 40 * day, T0 + 60)
    for interval in (60, 300, 3600, 86400):
        t = T0 // interval * interval
        (c,) = await store.candles(FOLKS, interval, t, T0 + day)
        assert (c["o"], c["c"]) == (1.0, 3.0), interval
        prior, inside = await store.candle_rows(FOLKS, interval, t, T0 + day)
        assert (prior["close"], inside["close"]) == (1.0, 3.0) and prior["t"] < t
    await put(store, 2, T0 - 3 * day, tick(1.5))
    await store.refresh_candles(T0 - 3 * day, T0 - 3 * day)
    assert (await store.candles(FOLKS, 300, T0, T0 + day))[0]["o"] == 1.5
    await put(store, 3, T0 - 3600, tick(2.0))
    await store.refresh_candles(T0 - 3600, T0 - 3600)
    assert (await store.candles(FOLKS, 300, T0, T0 + day))[0]["o"] == 2.0
    # An asset with nothing before it opens at its own first price.
    await put(store, 6, T0 + 90, tick(7.0, asset=JUNK))
    await store.refresh_candles(T0 + 90, T0 + 90)
    (c,) = await store.candles(JUNK, 300, T0, T0 + day)
    assert c["o"] == 7.0


async def test_a_refresh_that_skips_days_hides_them_until_they_are_refreshed(store):
    # What the background jobs would do if they started again after days off:
    # they look back a few hours, and older ticks then show nowhere.
    day = 86400
    await put(store, 1, T0 - 20 * day, tick(1.0))
    await store.refresh_candles(T0 - 20 * day, T0 - 20 * day)
    for i in range(1, 6):
        await put(store, 1 + i, T0 - (6 - i) * day, tick(1.0 + i))
    await put(store, 9, T0, tick(9.0))
    assert await store.candles_behind() > 19 * day
    whole = [c["c"] for c in await store.candles(FOLKS, 60, T0 - 6 * day, T0 + 60)]
    assert whole == [2.0, 3.0, 4.0, 5.0, 6.0, 9.0]
    await store._pool.execute("CALL refresh_continuous_aggregate('candles_1m', $1::timestamptz, $2::timestamptz)",
                              datetime.fromtimestamp(T0 - 3600, UTC),
                              datetime.fromtimestamp(T0 + 60, UTC))
    assert await store.candles_behind() == 0
    assert [c["c"] for c in await store.candles(FOLKS, 60, T0 - 6 * day, T0 + 60)] == [9.0]
    await store.refresh_candles(T0 - 20 * day, T0)
    assert [c["c"] for c in await store.candles(FOLKS, 60, T0 - 6 * day, T0 + 60)] == whole
