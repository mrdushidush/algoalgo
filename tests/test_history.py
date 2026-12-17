"""Blocks rebuilt from the indexer (adx.chain.indexed, adx.history).

tests/fixtures/indexer_rounds.json.gz holds, for each round in
tests/fixtures/blocks, the block headers of the round and the one before
it, and the txns the history fetch's searches return in it (every Tinyman V2
call, and every txn touching the round's other pools), as the indexer
served them on 12-16.
"""

import gzip
import json
from base64 import b64encode
from dataclasses import asdict
from pathlib import Path

import httpx
import pytest
from algosdk import account, encoding

from adx.chain.algod import Algod
from adx.chain.block import unpack_block
from adx.chain.indexed import rebuild, to_stxn
from adx.decode import swaps_in_block
from adx.history import Archive

FIX = Path(__file__).parent / "fixtures"
ROUNDS = json.loads(gzip.decompress((FIX / "indexer_rounds.json.gz").read_bytes()))


def fields(s, stored: bool = False) -> dict:
    d = asdict(s)
    d.pop("top_index")   # the intra-round offset in a rebuilt block
    d.pop("order", None)
    if stored:
        d.pop("raw", None)   # decoder-only (Pact v2): the database doesn't keep it
    return d


def rebuilt(rnd: int) -> dict:
    fx = ROUNDS[str(rnd)]
    (_, _, prev_tc), (_, ts, tc) = fx["headers"]
    return rebuild(rnd, ts, tc, prev_tc, fx["transactions"])


@pytest.mark.parametrize("rnd", sorted(int(r) for r in ROUNDS))
def test_a_rebuilt_round_decodes_the_same_swaps_as_its_block(rnd):
    block = unpack_block((FIX / "blocks" / f"{rnd}.msgpack").read_bytes())
    want = [fields(s) for s in swaps_in_block(block)]
    assert [fields(s) for s in swaps_in_block(rebuilt(rnd))] == want


def test_the_fixtures_cover_every_venue_top_level_and_routed():
    swaps = [s for r in ROUNDS for s in swaps_in_block(rebuilt(int(r)))]
    # Candidates' ids before the registries (Pact 3, STAMM 18): V1.1, V2, Pact,
    # STAMM, Pact v2 weighted and concentrated.
    assert {s.protocol_id for s in swaps} == {1, 2, 3, 18, 20, 21}
    assert any(s.via_app for s in swaps) and any(not s.via_app for s in swaps)


def _addr() -> str:
    return account.generate_account()[1]


def _b64(s: str) -> str:
    return b64encode(s.encode()).decode()


def test_local_state_deltas_are_keyed_by_account_index_shared_ones_last():
    sender, pool, other = _addr(), _addr(), _addr()
    t = {"tx-type": "appl", "sender": sender,
         "application-transaction": {"application-id": 7, "accounts": [pool],
                                     "application-args": [_b64("swap")]},
         "local-state-delta": [
             {"address": pool, "delta": [{"key": _b64("r"), "value": {"action": 2, "uint": 9}}]},
             {"address": sender, "delta": [{"key": _b64("s"), "value": {"action": 3}}]},
             {"address": other, "delta": [{"key": _b64("b"),
                                           "value": {"action": 1, "bytes": _b64("hi")}}]}],
         "logs": [_b64("x %i")]}
    st = to_stxn(t)
    ld = st["dt"]["ld"]
    assert ld[1] == {"r": {"at": 2, "ui": 9}}
    assert ld[0] == {"s": {"at": 3}}
    assert ld[2] == {"b": {"at": 1, "bs": "hi"}}
    assert st["dt"]["sa"] == [encoding.decode_address(other)]
    assert st["txn"]["apaa"] == [b"swap"] and st["txn"]["apat"] == [encoding.decode_address(pool)]


class FakeIndexer:
    """Rounds 99..109: headers (ts 1000 + r, counter 10 r), and pay txns
    that both searches return (each served twice), two to a page."""

    def __init__(self, fail_after: int | None = None):
        self.a, self.b = _addr(), _addr()
        self.calls = 0
        self.fail_after = fail_after

    def txn(self, rnd: int, intra: int) -> dict:
        return {"confirmed-round": rnd, "intra-round-offset": intra, "round-time": 1000 + rnd,
                "tx-type": "pay", "sender": self.a,
                "payment-transaction": {"amount": 1, "receiver": self.b}}

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        if self.fail_after is not None and self.calls > self.fail_after:
            raise httpx.ConnectError("down")
        q = request.url.params
        lo, hi = int(q["min-round"]), int(q["max-round"])
        start = int(q.get("next", "0"))
        if request.url.path == "/v2/block-headers":
            rows = [{"round": r, "timestamp": 1000 + r, "txn-counter": 10 * r}
                    for r in range(lo, hi + 1)]
            field = "blocks"
        else:
            rows = [self.txn(r, k) for r in range(lo, hi + 1) if r % 3 == 0 for k in (2, 5)]
            field = "transactions"
        page = rows[start:start + 2]
        body = {field: page}
        if page:
            body["next-token"] = str(start + 2)
        return httpx.Response(200, json=body)


async def test_a_stopped_fetch_goes_on_and_reads_each_txn_once(tmp_path):
    fake = FakeIndexer(fail_after=5)
    arc = Archive(tmp_path / "h")
    arc.plan(100, 109, [fake.b])
    idx = Algod("https://idx.test", transport=httpx.MockTransport(fake.handler))
    with pytest.raises(httpx.ConnectError):
        await arc.fetch(idx, concurrency=1)
    await idx.close()
    assert arc.pending()

    fake.fail_after = None
    arc = Archive(tmp_path / "h")       # as a new run finds it
    idx = Algod("https://idx.test", transport=httpx.MockTransport(fake.handler))
    await arc.fetch(idx, concurrency=2)
    await idx.close()
    assert not arc.pending()

    blocks = dict(arc.blocks(100, 109))
    assert sorted(blocks) == list(range(100, 110))
    b = blocks[102]["block"]
    assert (b["ts"], b["tc"]) == (1102, 1020)
    # Each txn once although both searches returned it, numbered from the
    # round before's counter: 1010 + intra + 1.
    assert [(st["_n"], st["_i"]) for st in b["txns"]] == [(1013, 2), (1016, 5)]
    assert blocks[101]["block"]["txns"] == []


STORE_ROUNDS = [67546961, 67546979, 67546986, 67546989]   # test_store's, with Pact swaps


def _archive_of_store_rounds(path: Path) -> Archive:
    """An archive of STORE_ROUNDS[0]..[-1] as a fetch leaves it: the real
    headers around each fixture round, made-up ones in between (no txns)."""
    arc = Archive(path)
    first, last = STORE_ROUNDS[0], STORE_ROUNDS[-1]
    arc.manifest = {"first": first, "last": last, "queries": {}}
    real = {r: (ts, tc) for k in STORE_ROUNDS for r, ts, tc in ROUNDS[str(k)]["headers"]}
    ts, tc = real[first - 1]
    rows = []
    for r in range(first - 1, last + 1):
        ts, tc = real.get(r, (ts + 3, tc))
        rows.append({"round": r, "timestamp": ts, "txn-counter": tc})
    arc._append(True, rows)
    arc._append(False, [t for k in STORE_ROUNDS for t in ROUNDS[str(k)]["transactions"]])
    arc.save()
    return arc


async def test_an_import_stores_what_the_blocks_hold(store, tmp_path, monkeypatch):
    from test_store import FakeAlgod

    from adx.history import HISTORY, import_rounds
    from adx.market.assets import AssetBook

    async def no_list(self):
        return None

    monkeypatch.setattr(AssetBook, "load_public_list", no_list)   # no network in tests
    arc = _archive_of_store_rounds(tmp_path / "h")
    first, last = STORE_ROUNDS[0], STORE_ROUNDS[-1]
    await import_rounds(arc, store, FakeAlgod(), first, last)

    want = [fields(s, stored=True) for r in STORE_ROUNDS
            for s in swaps_in_block(unpack_block((FIX / "blocks" / f"{r}.msgpack").read_bytes()))]
    assert len(want) > 20
    span = await store.block_span(first, last)
    assert [fields(s, stored=True)
            for s in await store.swaps_between(first, last, *span)] == want
    assert await store.gaps() == [] and (await store.bounds()).blocks == last - first + 1
    c = await store.cursor(HISTORY)
    assert (c.round, c.target) == (last, last)
    ticked = {r for r, _, _ in await store.ticks_between(first, last, *span)}
    assert ticked and ticked <= set(STORE_ROUNDS)


async def test_parts_imported_at_once_store_what_one_import_stores(store, tmp_path, monkeypatch):
    """Part 2 first (parts run at once, in any order), warmed up over part
    1's rounds: the same swaps, USD values and ticks as one import."""
    from test_store import FakeAlgod

    from adx.history import import_rounds
    from adx.market.assets import AssetBook

    async def no_list(self):
        return None

    monkeypatch.setattr(AssetBook, "load_public_list", no_list)
    arc = _archive_of_store_rounds(tmp_path / "h")
    first, last, mid = STORE_ROUNDS[0], STORE_ROUNDS[-1], 67546980

    async def stored():
        async with store._pool.acquire() as c:
            swaps = [tuple(r) for r in await c.fetch(
                "SELECT txn_offset, round, pool, amount_in, amount_out, usd, algo_usd "
                "FROM swaps ORDER BY txn_offset")]
            ticks = [tuple(r) for r in await c.fetch(
                "SELECT round, asset, usd FROM ticks ORDER BY round, asset")]
            await c.execute("TRUNCATE blocks, swaps, pools, assets, cursors, ticks")
        return swaps, ticks

    await import_rounds(arc, store, FakeAlgod(), first, last)
    one = await stored()
    assert one[0] and one[1] and any(s[5] for s in one[0] if s[1] > mid)

    await import_rounds(arc, store, FakeAlgod(), mid + 1, last, cursor="history-2",
                        warm=mid - first + 1)
    await import_rounds(arc, store, FakeAlgod(), first, mid, cursor="history-1")
    assert {c: ((await store.cursor(c)).round, (await store.cursor(c)).target)
            for c in ("history-1", "history-2")} == {"history-1": (mid, mid),
                                                     "history-2": (last, last)}
    assert await store.gaps() == []
    assert await stored() == one


async def test_a_check_of_imported_rounds_finds_them_the_same(store, tmp_path, monkeypatch):
    """Swaps, their USD values and hourly closes; a warmed-up check of the
    second part too (its first rounds compared after part 1's)."""
    from test_store import FakeAlgod

    from adx.history import check, import_rounds
    from adx.market.assets import AssetBook

    async def no_list(self):
        return None

    monkeypatch.setattr(AssetBook, "load_public_list", no_list)
    arc = _archive_of_store_rounds(tmp_path / "h")
    first, last, mid = STORE_ROUNDS[0], STORE_ROUNDS[-1], 67546980
    await import_rounds(arc, store, FakeAlgod(), first, last)

    whole = await check(arc, store, FakeAlgod(), first, last)
    part = await check(arc, store, FakeAlgod(), mid + 1, last, warm=mid - first + 1)
    for r in (whole, part):
        assert r["stored"] == r["rebuilt"] == r["same"] > 0
        assert not (r.get("missing") or r.get("extra") or r.get("differ")
                    or r.get("usd_priced_on_one_side"))
        assert r["closes"]["swap_usd"]["max"] == 0 and r["closes"]["all"]["max"] == 0


def test_blocks_refuse_an_unfinished_fetch_and_rounds_outside_it(tmp_path):
    arc = Archive(tmp_path / "h")
    arc.plan(100, 109, [])
    with pytest.raises(RuntimeError, match="isn't finished"):
        next(arc.blocks(100, 101))
    with pytest.raises(ValueError, match="use another --dir"):
        arc.plan(90, 109, [])
