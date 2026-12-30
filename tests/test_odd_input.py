"""What strangers put on the chain must not stop the follower: reserves no
column holds, args no decoder expects, and, whatever is left, a round that
keeps failing."""

import asyncio
import copy
import logging

import httpx
import msgpack
import pytest
from test_pact_v2 import (CL_ALGO_USDC, CL_ALGO_USDC_60, V2Algod, block, cl_app, swap,
                          weighted_app)
from test_store import ROUNDS, FakeAlgod, raw

import adx.decode as decode
from adx import ingest as ingest_mod
from adx.chain.algod import Usage
from adx.chain.block import as_bytes, walk
from adx.decode import swaps_in_block
from adx.decode.events import events_in_block
from adx.decode.pact_v2 import CL_SWAPPED
from adx.decode.stamm import SWAP_METHODS
from adx.decode.swap import MAX_UNITS, PROTOCOL_PACT_CL, PROTOCOL_PACT_WEIGHTED, PROTOCOL_TINYMAN_V2
from adx.ingest import SKIP_AFTER, SKIP_RUN, Ingest
from adx.market.assets import ALGO, USDC, AssetBook, storable_text
from adx.market.pact_v2 import FLIP, SCALE, PactV2Apps, even_reserves, weighted_reserves
from adx.pipeline import storable

V2_ROUND = 67935002
JUNK_A, JUNK_B = 4_000_000_001, 4_000_000_002


# -- reserves worked out from a price ---------------------------------------

def test_reserves_past_what_a_column_holds_price_nothing():
    assert even_reserves(2.0 * MAX_UNITS, 1.0)[1] <= 10**20     # the most that fits
    assert even_reserves(1e21, 1.0) == (0, 0)
    assert even_reserves(1e15, 1e-12) == (0, 0)      # b fits, a doesn't
    assert even_reserves(1e19, 1e-300) == (0, 0)     # nor does a float's infinity
    # A 1% / 99% pool of a token near the supply limit.
    assert weighted_reserves(2**64 - 1, 10**6, 100) == (0, 0)


@pytest.mark.parametrize("price, tick", [
    (int(SCALE / 1000**0.5), 1),       # 1000 b per a: two tokens of 1e18 units each
    (1, 1),                            # the end of the normal domain: 3.4e38 b per a
    (1, FLIP + 1),                     # and of the flipped one
])
async def test_a_pool_at_an_absurd_price_is_kept_without_one(price, tick):
    apps = PactV2Apps(V2Algod({CL_ALGO_USDC_60: cl_app(a=JUNK_A, b=JUNK_B)}))
    pool = await apps.pool(CL_ALGO_USDC_60)
    pool.held, pool.next_read = (1e18, 1e18), float("inf")
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, JUNK_A, 1000, JUNK_B, 1000, price=price, tick=tick)
    assert await apps.accept(s) and storable(s)
    assert s.reserves == {JUNK_A: 0, JUNK_B: 0}


async def test_an_honest_pool_traded_to_the_end_of_its_range_doesnt_overflow():
    # All its ALGO bought: next to none left, at a price that stands for "none".
    apps = PactV2Apps(V2Algod({CL_ALGO_USDC_60: cl_app()}))
    pool = await apps.pool(CL_ALGO_USDC_60)
    pool.held, pool.next_read = (1_000_003.0, 5e9), float("inf")
    s = swap(PROTOCOL_PACT_CL, CL_ALGO_USDC_60, USDC, 10, ALGO, 1_000_000, price=1, tick=1)
    assert await apps.accept(s) and s.reserves == {ALGO: 0, USDC: 0}


async def test_a_weighted_pool_past_the_limit_too():
    apps = PactV2Apps(V2Algod({CL_ALGO_USDC: weighted_app(weight_a=100)}))
    s = swap(PROTOCOL_PACT_WEIGHTED, CL_ALGO_USDC, ALGO, 10, USDC, 1,
             reserve_a=2**64 - 1, reserve_b=10**6)
    assert await apps.accept(s) and s.reserves == {ALGO: 0, USDC: 0}


def test_whatever_the_protocol_a_swap_fits_its_columns():
    s = swap(PROTOCOL_TINYMAN_V2, 1, ALGO, 2**64 - 1, USDC, 1)
    s.reserves = {ALGO: 2**64 - 1, USDC: 5}
    assert storable(s) and s.reserves == {ALGO: 2**64 - 1, USDC: 5}     # a real balance
    s.reserves = {ALGO: MAX_UNITS + 1, USDC: 5}
    assert storable(s) and s.reserves == {ALGO: 0, USDC: 0}
    s.reserves = {ALGO: -1, USDC: 5}
    assert storable(s) and s.reserves == {ALGO: 0, USDC: 0}
    s.amount_out = MAX_UNITS + 1
    assert not storable(s)


# -- odd txns ---------------------------------------------------------------

def _call(args, **more) -> dict:
    """A block of one real-looking group: a payment, then an app call with
    these args."""
    snd, app = b"\x01" * 32, 777
    pay = {"txn": {"type": "pay", "snd": snd, "rcv": b"\x02" * 32, "amt": 5}}
    call = {"txn": {"type": "appl", "snd": snd, "apid": app, "apaa": args, **more},
            "dt": {"gd": {"xa": {"at": 2, "ui": 1}}}}
    return {"block": {"rnd": 9, "ts": 1, "tc": 2, "txns": [pay, call]}}


@pytest.mark.parametrize("selector", sorted(SWAP_METHODS))
def test_a_swap_call_with_empty_args_is_no_swap(selector):
    # An empty arg is a nil in algod's msgpack.
    for args in ([selector, None, b"\0" * 8], [selector, b"\0" * 8, None], [selector, b"", b""]):
        blk = msgpack.unpackb(msgpack.packb(_call(args)), raw=False)
        assert swaps_in_block(blk) == []


def test_a_txn_no_decoder_can_read_costs_only_itself(monkeypatch, caplog):
    blk = block(V2_ROUND)
    want = swaps_in_block(blk)
    odd = {want[0].offset, want[2].offset}
    real = decode.tinyman_v2.decode

    def trip(ref, rnd, ts):
        if ref.counter in odd:
            raise KeyError("snd")
        return real(ref, rnd, ts)

    monkeypatch.setattr(decode.tinyman_v2, "decode", trip)
    with caplog.at_level(logging.WARNING):
        got = swaps_in_block(blk)
    assert [s.offset for s in got] == [s.offset for s in want if s.offset not in odd]
    lines = [r.getMessage() for r in caplog.records]
    assert len(lines) == 1 and "2 txn(s) left out" in lines[0]      # one line a block


def test_an_event_that_cant_be_read_costs_only_itself():
    a, b = b"\x01" * 32, b"\x02" * 32
    good = {"txn": {"type": "pay", "snd": a, "rcv": b, "amt": 7}}
    bad = {"txn": {"type": "pay", "rcv": b, "amt": 7}}           # no sender
    blk = {"block": {"rnd": 9, "ts": 1, "tc": 3, "txns": [good, bad, good]}}
    assert [e.offset for e in events_in_block(blk)] == [1, 3]


async def test_a_token_name_postgres_refuses_is_cleaned():
    assert storable_text("a\x00b") == "ab" and storable_text("x\ud800y") == "xy"
    assert storable_text(None) == "" and storable_text("Ünï 🐳") == "Ünï 🐳"

    class Named:
        async def asset(self, aid):
            return {"params": {"unit-name": "\x00", "name": "N\x00", "url": "u\x00\udfff"}}

    book = AssetBook(Named(), None)
    await book.ensure([5])
    a = book.get(5)
    assert (a.ticker, a.name, a.url) == ("#5", "N", "u")


# -- a round that keeps failing ----------------------------------------------

@pytest.fixture
def follower(tmp_path, monkeypatch):
    """run() from round 12 to 40, no database and no waiting; `fail` says
    which rounds fail and how. Gives (rounds taken, sleeps, the follower)."""
    async def go(fail, last=40, tries_max=10_000):
        class Source:
            usage = Usage()
            on_fallback = False

            async def last_round(self):
                return last

            async def block(self, rnd):
                return b""

            async def wait_after(self, rnd):
                raise asyncio.CancelledError      # caught up: the way out

        ing = Ingest(Source(), tmp_path, 0, concurrency=2)
        took, slept, tries = [], [], []
        real = asyncio.sleep

        async def sleep(s):
            slept.append(s)
            await real(0)

        async def handle(rnd, raw):
            tries.append(rnd)
            if len(tries) > tries_max:
                raise asyncio.CancelledError
            e = fail(rnd, tries.count(rnd))
            if e is not None:
                raise e
            took.append(rnd)

        async def start():
            return 12

        async def nothing():
            pass

        monkeypatch.setattr(ingest_mod.asyncio, "sleep", sleep)
        monkeypatch.setattr(ing, "_handle", handle)
        monkeypatch.setattr(ing, "_start_round", start)
        monkeypatch.setattr(ing.assets, "load_public_list", nothing)
        with pytest.raises(asyncio.CancelledError):
            await ing.run()
        return took, slept, ing
    return go


async def test_a_round_that_keeps_failing_is_left_out_and_the_rest_follows(follower, caplog):
    took, slept, ing = await follower(lambda rnd, _: TypeError("odd") if rnd == 20 else None)
    assert took == [r for r in range(12, 41) if r != 20]
    assert ing.skipped == 1 and list(ing.last_skipped) == [20]
    assert slept == [3, 6, 12] and len(slept) == SKIP_AFTER - 1
    assert "round 20 LEFT OUT after 4 tries (TypeError)" in caplog.text


async def test_a_round_that_fails_a_few_times_is_kept(follower):
    took, _, ing = await follower(
        lambda rnd, n: ValueError("half a reply") if rnd == 20 and n < SKIP_AFTER else None)
    assert took == list(range(12, 41)) and ing.skipped == 0


@pytest.mark.parametrize("error", [httpx.ReadTimeout("slow"), ConnectionError("db gone"),
                                   TimeoutError(), OSError("refused")])
async def test_an_outage_never_costs_a_round(follower, error):
    took, slept, ing = await follower(lambda rnd, n: error if rnd == 20 and n < 30 else None)
    assert took == list(range(12, 41)) and ing.skipped == 0
    assert max(slept) == 300


async def test_a_bug_that_fails_every_round_stops_instead_of_dropping_them(follower):
    took, _, ing = await follower(lambda rnd, _: KeyError("x"), last=100, tries_max=200)
    assert took == [] and ing.skipped == SKIP_RUN
    assert list(ing.last_skipped)[-1] == 12 + SKIP_RUN - 1


async def test_rounds_failing_one_after_another_each_get_their_tries(follower):
    took, _, ing = await follower(lambda rnd, _: IndexError() if rnd in (20, 21, 30) else None)
    assert took == [r for r in range(12, 41) if r not in (20, 21, 30)]
    assert ing.skipped == 3


# -- all of it, against the database ------------------------------------------

def _absurd(rnd: int) -> bytes:
    """The fixture block with its first concentrated swap ending at a price
    of 3.4e38, as a swap in a pool of two worthless tokens can."""
    blk = copy.deepcopy(block(rnd))
    for ref in walk(blk):
        for i, lg in enumerate(ref.dt.get("lg") or []):
            b = as_bytes(lg)
            if ref.txn.get("apid") == CL_ALGO_USDC and b[:4] == CL_SWAPPED:
                b = b[:84] + (1).to_bytes(8, "big") + (1).to_bytes(8, "big") + b[100:]
                ref.stxn["dt"]["lg"][i] = b
    return msgpack.packb(blk, use_bin_type=True, unicode_errors="surrogateescape")


class AbsurdAlgod(FakeAlgod):
    async def block(self, rnd):
        return _absurd(rnd) if rnd == V2_ROUND else await super().block(rnd)


async def test_the_follower_stores_a_block_with_an_absurd_pool(store, tmp_path, monkeypatch):
    ing = Ingest(AbsurdAlgod(), tmp_path, 0, store=store)
    pool = await ing.pact_v2.pool(CL_ALGO_USDC)
    pool.held, pool.next_read = (1e12, 1e11), float("inf")
    ing.tip = V2_ROUND
    await ing._handle(V2_ROUND, await ing.algod.block(V2_ROUND))
    assert (await store.cursor("follow")).round == V2_ROUND
    p = next(p for p in await store.load_pools() if p.app_id == CL_ALGO_USDC)
    assert (p.reserve_a, p.reserve_b) == (0, 0)


async def test_without_the_limits_the_database_refuses_that_block(store, tmp_path, monkeypatch):
    """What the limits are for: the same block, with them off."""
    monkeypatch.setattr("adx.market.pact_v2.MAX_UNITS", float("inf"))
    monkeypatch.setattr("adx.pipeline.MAX_UNITS", float("inf"))
    ing = Ingest(AbsurdAlgod(), tmp_path, 0, store=store)
    pool = await ing.pact_v2.pool(CL_ALGO_USDC)
    pool.held, pool.next_read = (1e12, 1e11), float("inf")
    with pytest.raises(ingest_mod.BAD_ROUND):
        await ing._handle(V2_ROUND, await ing.algod.block(V2_ROUND))
    assert await store.cursor("follow") is None


async def test_a_round_left_out_shows_as_a_gap(store, tmp_path, monkeypatch):
    ing = Ingest(FakeAlgod(), tmp_path, 0, store=store)
    first, odd, last = ROUNDS[0], ROUNDS[0] + 1, ROUNDS[0] + 2
    ing.tip = last
    for r in (first, last):
        await ing._handle(r, raw(r) if r in ROUNDS else await ing.algod.block(r))
    assert await store.gaps() == [(odd, odd)]
