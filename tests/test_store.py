"""Storage against a real Postgres + TimescaleDB (see conftest.py): rounds
stored with their cursor, idempotent rewrites, a restart that rebuilds the
same live state from the database, gaps, and the backfill."""

import asyncio
from pathlib import Path

import msgpack
import pytest
from algosdk.logic import get_application_address

from adx.backfill import Backfill
from adx.chain.algod import Usage
from adx.chain.block import unpack_block
from adx.db.store import BACKFILL, FOLLOW
from adx.decode import swaps_in_block
from adx.decode.swap import (PACT_V2_PROTOCOLS, PROTOCOL_PACT, PROTOCOL_PACT_WEIGHTED,
                             PROTOCOL_TINYMAN_V2, STAMM_PROTOCOLS, Swap)
from adx.ingest import Ingest
from adx.market import pact_v2
from adx.market.assets import ALGO, USDC
from adx.market.pools import PACT_FACTORIES, STAMM_FACTORIES, Pool
from adx.pipeline import BlockData

BLOCKS = Path(__file__).parent / "fixtures" / "blocks"
ROUNDS = [67546961, 67546979, 67546986, 67546989]


def raw(rnd: int) -> bytes:
    return (BLOCKS / f"{rnd}.msgpack").read_bytes()


def _pact_configs() -> dict[int, bytes]:
    """Each fixture Pact pool's CONFIG: its two assets, as its swaps name them."""
    out = {}
    for f in BLOCKS.glob("*.msgpack"):
        for s in swaps_in_block(unpack_block(f.read_bytes())):
            if s.protocol_id == PROTOCOL_PACT:
                out[s.app_id] = b"".join(a.to_bytes(8, "big") for a in s.order)
    return out


def _stamm_pools() -> dict[int, tuple[int, int, int]]:
    """Each fixture STAMM pool: (its generation's protocol id, aa, ab)."""
    out = {}
    for f in BLOCKS.glob("*.msgpack"):
        for s in swaps_in_block(unpack_block(f.read_bytes())):
            if s.protocol_id in STAMM_PROTOCOLS:
                out[s.app_id] = (s.protocol_id, *sorted((s.asset_in, s.asset_out)))
    return out


def _pact_v2_pools() -> dict[int, tuple[int, int, int]]:
    """Each fixture Pact v2 pool: (its kind's protocol id, a, b)."""
    out = {}
    for f in BLOCKS.glob("*.msgpack"):
        for s in swaps_in_block(unpack_block(f.read_bytes())):
            if s.protocol_id in PACT_V2_PROTOCOLS:
                out[s.app_id] = (s.protocol_id, *sorted((s.asset_in, s.asset_out)))
    return out


class FakeAlgod:
    """Fixture blocks, an empty block for any other round, made-up asset
    params, and every "SWAP" app of the fixtures is a Pact constant-product
    pool its factory made (the older ones are in the legacy list), but the
    STAMM pools, which their generation's factory made, and the Pact v2
    pools, which Pact's v2 factory made: weighted ones 50/50, concentrated
    ones with no tick boxes (so their swaps carry no reserves)."""

    CONFIGS = _pact_configs()
    STAMM = _stamm_pools()
    PACT_V2 = _pact_v2_pools()

    def __init__(self):
        self.reads = 0
        self.usage = Usage()

    async def block(self, rnd: int) -> bytes:
        path = BLOCKS / f"{rnd}.msgpack"
        if path.exists():
            return path.read_bytes()
        return msgpack.packb({"block": {"rnd": rnd, "ts": 1796326000 + rnd - 67546961,
                                        "tc": 0, "txns": []}})

    async def asset(self, aid: int) -> dict:
        self.reads += 1
        return {"params": {"unit-name": f"A{aid}", "name": f"Asset {aid}", "decimals": 6,
                           "total": 2**64 - 1}}

    async def application(self, app_id: int) -> dict:
        self.reads += 1
        if app_id in self.STAMM:
            protocol, aa, ab = self.STAMM[app_id]
            factory = next(f for f, p in STAMM_FACTORIES.items() if p == protocol)
            return {"creator": get_application_address(factory),
                    "global": {"aa": aa, "ab": ab, "xa": 1, "xb": 1}}
        if app_id in self.PACT_V2:
            protocol, a, b = self.PACT_V2[app_id]
            if protocol == PROTOCOL_PACT_WEIGHTED:
                gs = {"asset_a": a, "asset_b": b, "weight_a": 5000, "reserve_a": 1, "reserve_b": 1}
            else:
                gs = {"a": a, "b": b, "tick_spacing": 1, "current_price": 2**63,
                      "current_tick": pact_v2.FLIP}
            return {"creator": pact_v2.CREATOR, "global": gs}
        return {"creator": get_application_address(PACT_FACTORIES[0]),
                "global": {"CONFIG": self.CONFIGS.get(app_id, b""), "A": 1, "B": 1, "LTID": 1}}

    async def local_state(self, *_):
        return None

    async def box_names(self, app_id: int) -> list[bytes]:
        return []

    async def box(self, app_id: int, name: bytes) -> bytes | None:
        return None

    async def last_round(self) -> int:
        return ROUNDS[-1]

    async def wait_after(self, rnd: int) -> int:
        raise asyncio.CancelledError  # the test's way out of run()


async def follow(store, tmp_path, rounds=ROUNDS) -> Ingest:
    ing = Ingest(FakeAlgod(), tmp_path, 0, store=store)
    ing.tip = rounds[-1]
    for r in rounds:
        await ing._handle(r, raw(r))
    return ing


async def test_rounds_round_trip_with_the_cursor_and_rewrites_change_nothing(store, tmp_path):
    ing = await follow(store, tmp_path)
    expected = [s for r in ROUNDS for s in swaps_in_block(unpack_block(raw(r)))]
    assert len(expected) > 20
    ts0, ts1 = await store.block_ts(ROUNDS[0]), await store.block_ts(ROUNDS[-1])
    assert await store.swaps_between(ROUNDS[0], ROUNDS[-1], ts0, ts1) == expected
    assert (await store.cursor(FOLLOW)).round == ROUNDS[-1]
    b = await store.bounds()
    assert (b.first, b.last, b.blocks) == (ROUNDS[0], ROUNDS[-1], 4)
    before = await store.stats()
    assert before["swaps"] == len(expected) and before["pools"] > 0
    # Every asset the swaps touched was stored with them.
    stored = {a["id"] for a in await store.load_assets()}
    assert {a for s in expected for a in (s.asset_in, s.asset_out)} - {ALGO} <= stored

    # The same rounds again (a restart that re-fetches, a backfill overlap).
    for r in ROUNDS:
        data = await ing.proc.process(r, raw(r))
        await store.write([data], [ing.pools.pools[a] for a in data.pools], cursor=FOLLOW)
    after = await store.stats()
    assert (after["swaps"], after["pools"]) == (before["swaps"], before["pools"])


async def test_a_restart_rebuilds_the_same_live_state_from_the_database(store, tmp_path):
    live = await follow(store, tmp_path)
    algod = FakeAlgod()
    again = Ingest(algod, tmp_path, 0, store=store)
    again.assets.load_rows(await store.load_assets())
    again.tip = ROUNDS[-1]
    assert await again._start_round() == ROUNDS[-1] + 1
    assert again.source == "database" and again.resumed_from == ROUNDS[-1]
    assert algod.reads == 0  # no asset or Pact reads: all of it was stored
    a, b = live.market.snapshot(), again.market.snapshot()
    assert a["trades"] and a["assets"]
    assert b == a


async def test_rebuild_starts_pools_where_they_stood_before_the_window(store, tmp_path):
    # Push the first round three hours back, out of the rebuild's window:
    # the rebuild must match a follower whose pools saw that round but whose
    # market only saw the rest.
    await follow(store, tmp_path)
    async with store._pool.acquire() as c:
        for table in ("blocks", "swaps"):
            await c.execute(f"UPDATE {table} SET ts = ts - interval '3 hours' WHERE round = $1",
                            ROUNDS[0])
    ref = Ingest(FakeAlgod(), tmp_path, 0)  # no database
    await ref.proc.process(ROUNDS[0], raw(ROUNDS[0]))
    ref.tip = ROUNDS[-1]
    for r in ROUNDS[1:]:
        await ref._handle(r, raw(r))
    again = Ingest(FakeAlgod(), tmp_path, 0, store=store)
    again.assets.load_rows(await store.load_assets())
    assert await again.rebuild(ROUNDS[-1])
    snap = again.market.snapshot()
    assert [b["round"] for b in snap["blocks"]] == ROUNDS[1:]
    assert snap == ref.market.snapshot()
    for addr, p in ref.pools.pools.items():
        q = again.pools.pools[addr]
        assert (q.reserve_a, q.reserve_b, q.round) == (p.reserve_a, p.reserve_b, p.round)


async def test_gaps_and_a_backfill_that_fills_them(store, tmp_path):
    await follow(store, tmp_path)
    assert await store.gaps() == [(67546962, 67546978), (67546980, 67546985),
                                  (67546987, 67546988)]
    bf = Backfill(FakeAlgod(), store, concurrency=2, batch_seconds=0)
    bf.assets.load_public_list = _no_list  # no network in tests
    await bf.start(67546980, 67546988)
    assert await store.gaps() == [(67546962, 67546978)]
    c = await store.cursor(BACKFILL)
    assert (c.round, c.target) == (67546988, 67546988)
    assert not await bf.resume()  # done
    # A job saved part-way resumes where it stopped.
    await store.set_cursor(BACKFILL, 67546970, 67546978)
    assert await bf.resume()
    assert await store.gaps() == [(67546962, 67546970)]
    assert await bf.fill_gaps() == 1
    assert await store.gaps() == []
    assert (await store.bounds()).blocks == 67546989 - 67546961 + 1


async def _no_list():
    return None


async def test_pool_reserves_only_move_forward_and_uint64_amounts_fit(store):
    big = 2**64 - 1

    def swap(rnd: int, r_algo: int, r_usdc: int) -> Swap:
        return Swap(round=rnd, timestamp=1796326000 + rnd, offset=rnd * 10, group="",
                    top_index=0, protocol_id=PROTOCOL_TINYMAN_V2, pool="P", app_id=1,
                    trader="T", executor=None, via_app=None, asset_in=ALGO, amount_in=big,
                    asset_out=USDC, amount_out=1, reserves={ALGO: r_algo, USDC: r_usdc})

    def block(s: Swap) -> BlockData:
        return BlockData(s.round, s.timestamp, 1, 0, [s], [None], None)

    # The follower writes round 20, then a backfill writes the older round 10.
    await store.write([block(swap(20, 1000, big))],
                      [Pool("P", PROTOCOL_TINYMAN_V2, 1, USDC, ALGO, big, 1000, 20)])
    await store.write([block(swap(10, 500, 50))],
                      [Pool("P", PROTOCOL_TINYMAN_V2, 1, USDC, ALGO, 50, 500, 10)])
    (p,) = await store.load_pools()
    assert (p.reserve_a, p.reserve_b, p.round, p.swap_ts) == (big, 1000, 20, 1796326020)
    first = await store._pool.fetchval("SELECT first_round FROM pools WHERE address = 'P'")
    assert first == 10
    assert await store.pools_before(["P"], 20) == {"P": (10, {ALGO: 500, USDC: 50}, 1796326010)}
    assert await store.pools_before(["P"], 10) == {}
    # A read of the pool's reserves moves its round, not its last swap.
    assert await store.set_pool_reserves("P", 7, 8, 30)
    (p,) = await store.load_pools()
    assert (p.reserve_a, p.round, p.swap_ts) == (7, 30, 1796326020)
    got = await store.swaps_between(0, 100, 1796326000, 1796326100)
    assert [s.amount_in for s in got] == [big, big]


async def test_source_usage_is_kept_per_day_and_never_goes_back(store):
    from datetime import date

    d = date(2026, 12, 3)
    await store.save_usage(d, FOLLOW, 100, 5000)
    await store.save_usage(d, FOLLOW, 40, 9000)   # a restart that seeded low
    await store.save_usage(d, BACKFILL, 7, 70)
    assert await store.usage(d) == {FOLLOW: (100, 9000), BACKFILL: (7, 70)}
    assert await store.usage(date(2026, 12, 4)) == {}


async def test_run_rebuilds_once_then_follows(store, tmp_path):
    # The whole start path of run(), as a restart takes it: one rebuild,
    # then following from the next round.
    live = await follow(store, tmp_path)
    ing = Ingest(FakeAlgod(), tmp_path, 0, store=store)
    ing.assets.load_public_list = _no_list
    with pytest.raises(asyncio.CancelledError):
        await ing.run()
    assert ing.resumed_from == ROUNDS[-1] and ing.live
    assert ing.market.snapshot() == live.market.snapshot()


async def test_an_assets_latest_swaps_either_way_newest_first(store, tmp_path):
    await follow(store, tmp_path)
    expected = [s for r in ROUNDS for s in swaps_in_block(unpack_block(raw(r)))]
    for asset in (ALGO, USDC):
        mine = [s for s in expected if asset in (s.asset_in, s.asset_out)]
        mine.sort(key=lambda s: (s.timestamp, s.offset), reverse=True)
        assert len(mine) > 3
        got = await store.asset_swaps(asset, 3)
        assert [(r["round"], r["txn_offset"]) for r in got] == [(s.round, s.offset) for s in mine[:3]]
        every = await store.asset_swaps(asset, 100)
        assert len(every) == len(mine)
        assert all(asset in (r["asset_in"], r["asset_out"]) for r in every)
    assert await store.asset_swaps(424242, 10) == []
