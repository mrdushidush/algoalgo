"""Address names: our labels, known apps, pools, NFD names (adx/market/names.py)."""

import json
import time

import httpx
from algosdk.logic import get_application_address

from adx.decode.swap import PROTOCOL_PACT_STABLE, PROTOCOL_TINYMAN_V2
from adx.market import names as nm
from adx.market.assets import ALGO, USDC, Asset, AssetBook
from adx.market.names import Names, NfdClient, RateLimited, load_labels, pool_name
from adx.market.pools import Pool, PoolBook

A1 = "RSV2YCHXA7MWGFTX3WYI7TVGAS5W5XH5M7ZQVXPPRQ7DNTNW36OW2TRR6I"
A2 = "NRLA7VZ2YV6WOS2LBS3UK25DB463XRSNG63BYNQI6CSGGROFWVQ2EKBQSI"
A3 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ"
POOL = "2PIFZW53RHCSFSYMCFUBW4XOCXOMB7XOYQSQ6KGT3KVGJTL4HM6COZRNMM"
FAKE = 4242


def book() -> AssetBook:
    b = AssetBook(None, None)
    b._assets[USDC] = Asset(USDC, "USDC", "USDC", 6, listed=True)
    b._assets[FAKE] = Asset(FAKE, "USDC", "Totally USDC", 6)   # not on any list
    return b


def pools() -> PoolBook:
    p = PoolBook()
    p.add(Pool(POOL, PROTOCOL_TINYMAN_V2, 1002541853, USDC, ALGO))
    return p


def labels_file(tmp_path, entries) -> object:
    f = tmp_path / "labels.json"
    f.write_text(json.dumps({"labels": entries}), encoding="utf-8")
    return f


# -- names we know ---------------------------------------------------------

def test_pool_names_put_the_money_like_asset_second():
    b = book()
    assert pool_name(Pool(POOL, PROTOCOL_TINYMAN_V2, 1, USDC, ALGO), b) == "Tinyman ALGO/USDC pool"
    assert pool_name(Pool(POOL, PROTOCOL_PACT_STABLE, 1, FAKE, USDC), b) == "Pact USDC #4242/USDC stable pool"


def test_an_unlisted_asset_keeps_its_id_in_a_pool_name():
    # A made-up "USDC" can't pass as the real one in a pool's name either.
    assert "USDC #4242" in pool_name(Pool(POOL, PROTOCOL_TINYMAN_V2, 1, FAKE, ALGO), book())


def test_known_apps_and_the_donation_address_are_named():
    n = Names(pools(), book(), donation_address=A3, labels_path=None)
    assert n.get(get_application_address(971388781)) == {
        "name": "Folks Finance General loans", "kind": "protocol"}
    assert n.get(get_application_address(1134695678))["name"] == "Folks xALGO staking"
    assert n.get(A3) == {"name": "AlgoAlgo donations", "kind": "protocol"}
    assert n.get(POOL) == {"name": "Tinyman ALGO/USDC pool", "kind": "pool"}
    assert n.get(A1) is None


def test_curated_labels_need_a_valid_address_a_name_and_a_source(tmp_path, caplog):
    f = labels_file(tmp_path, [
        {"address": A1, "name": "Example Exchange", "category": "exchange",
         "source": "https://example.com/our-wallets"},
        {"address": A2, "name": "No source", "category": "exchange"},
        {"address": A2[:-1] + "A", "name": "Bad checksum", "source": "https://x.test"},
        {"address": A3, "name": "Wrong category", "category": "whale", "source": "https://x.test"},
        {"address": A3, "name": "Plain http", "category": "other", "source": "http://x.test"},
    ])
    got = load_labels(f)
    assert got == {A1: {"name": "Example Exchange", "kind": "label", "cat": "exchange",
                        "src": "https://example.com/our-wallets"}}
    assert caplog.text.count("skipped") == 4


def test_a_curated_label_wins_over_what_our_code_knows(tmp_path):
    f = labels_file(tmp_path, [{"address": A3, "name": "Someone", "category": "other",
                                "source": "https://x.test/proof"}])
    n = Names(pools(), book(), donation_address=A3, labels_path=f)
    assert n.get(A3)["kind"] == "label"


def test_the_shipped_labels_file_loads():
    # Whatever is in it must pass its own rules (and it must parse).
    data = json.loads(nm.LABELS_PATH.read_text(encoding="utf-8"))
    assert len(load_labels(nm.LABELS_PATH)) == len(data["labels"])


def test_label_names_are_cleaned_and_cut(tmp_path):
    f = labels_file(tmp_path, [{"address": A1, "name": "Evil‮Name" + "x" * 80,
                                "category": "other", "source": "https://x.test"}])
    name = load_labels(f)[A1]["name"]
    assert "‮" not in name and len(name) == nm.NAME_MAX


# -- NFD ---------------------------------------------------------------------

def nfd(handler) -> NfdClient:
    return NfdClient("https://nfd.test/nfd/lookup", transport=httpx.MockTransport(handler))


def record(name, ca, **kw):
    return {"name": name, "caAlgo": ca, "expired": False, **kw}


async def test_nfd_lookup_keeps_only_verified_well_formed_names():
    seen = {}

    def handler(req: httpx.Request):
        seen["addresses"] = req.url.params.get_list("address")
        seen["view"] = req.url.params.get("view")
        return httpx.Response(200, json={
            A1: record("nfdomains.algo", [A1]),
            A2: record("someone.algo", []),                  # not a verified address
            A3: record("BAD NAME", [A3]),                    # not an NFD name
        })

    c = nfd(handler)
    assert await c.lookup([A1, A2, A3]) == {A1: "nfdomains.algo"}
    assert seen == {"addresses": [A1, A2, A3], "view": "tiny"}
    await c.close()


async def test_nfd_lookup_skips_expired_names_and_takes_a_subdomain():
    def handler(req):
        return httpx.Response(200, json={
            A1: record("old.algo", [A1], expired=True),
            A2: record("pay.alice.algo", [A2]),
        })

    c = nfd(handler)
    assert await c.lookup([A1, A2]) == {A2: "pay.alice.algo"}
    await c.close()


async def test_nfd_404_means_none_and_429_pauses():
    c = nfd(lambda req: httpx.Response(404, json={"name": "notFound"}))
    assert await c.lookup([A1]) == {}
    await c.close()
    c = nfd(lambda req: httpx.Response(429, json={"limit": 5, "secsRemaining": 42}))
    try:
        await c.lookup([A1])
        raise AssertionError("expected RateLimited")
    except RateLimited as e:
        assert e.seconds == 42
    await c.close()


class FakeNfd:
    def __init__(self, answers=None, fail=None):
        self.answers = answers or {}
        self.fail = fail
        self.calls: list[list[str]] = []

    async def lookup(self, addresses):
        self.calls.append(list(addresses))
        if self.fail is not None:
            raise self.fail
        return {a: n for a, n in self.answers.items() if a in addresses}

    async def close(self):
        pass


async def test_unknown_addresses_are_looked_up_once_and_then_named():
    fake = FakeNfd({A1: "alice.algo"})
    n = Names(pools(), book(), labels_path=None, client=fake)
    assert n.of([A1, A2, POOL]) == {POOL: {"name": "Tinyman ALGO/USDC pool", "kind": "pool"}}
    assert await n.lookup_once() == {A1: {"name": "alice.algo", "kind": "nfd"}}
    assert fake.calls == [[A1, A2]]          # the pool isn't asked about
    assert n.of([A1, A2])[A1]["kind"] == "nfd"
    assert await n.lookup_once() == {}       # both cached now, the miss too
    assert len(fake.calls) == 1


async def test_lookups_go_twenty_at_a_time_oldest_first():
    fake = FakeNfd()
    n = Names(PoolBook(), book(), labels_path=None, client=fake)
    addrs = [f"{i:058d}" for i in range(45)]
    n.of(addrs)
    for _ in range(3):
        await n.lookup_once()
    assert [len(c) for c in fake.calls] == [20, 20, 5]
    assert fake.calls[0][0] == addrs[0]


async def test_a_failed_lookup_keeps_its_addresses_and_pauses():
    fake = FakeNfd(fail=httpx.ConnectError("down"))
    n = Names(PoolBook(), book(), labels_path=None, client=fake)
    n.of([A1, A2])
    assert await n.lookup_once() == {}
    assert n.paused_until > time.time()
    assert await n.lookup_once() == {}       # paused: no second request
    assert len(fake.calls) == 1
    n.paused_until = 0
    fake.fail, fake.answers = None, {A2: "bob.algo"}
    assert await n.lookup_once() == {A2: {"name": "bob.algo", "kind": "nfd"}}
    assert fake.calls[-1] == [A1, A2]        # same order as before


async def test_a_rate_limit_pauses_for_what_the_api_says():
    fake = FakeNfd(fail=RateLimited(30))
    n = Names(PoolBook(), book(), labels_path=None, client=fake)
    n.of([A1])
    await n.lookup_once()
    assert 25 < n.paused_until - time.time() <= 30
    assert n.stats()["queued"] == 1


async def test_misses_expire_and_are_asked_again(monkeypatch):
    fake = FakeNfd()
    n = Names(PoolBook(), book(), labels_path=None, client=fake)
    n.of([A1])
    await n.lookup_once()
    n.of([A1])
    assert n.stats()["queued"] == 0          # a fresh miss isn't asked again
    real = time.time
    monkeypatch.setattr(nm.time, "time", lambda: real() + nm.NFD_MISS_TTL + 1)
    n.of([A1])
    assert n.stats()["queued"] == 1


def test_without_a_client_nothing_is_queued():
    n = Names(PoolBook(), book(), labels_path=None, client=None)
    n.of([A1])
    assert n.stats()["queued"] == 0


def test_a_full_queue_drops_the_oldest(monkeypatch):
    monkeypatch.setattr(nm, "MAX_QUEUED", 3)
    n = Names(PoolBook(), book(), labels_path=None, client=FakeNfd())
    n.of(["a" * 58, "b" * 58, "c" * 58, "d" * 58])
    assert list(n._queue) == ["b" * 58, "c" * 58, "d" * 58]


def test_lookup_false_only_names_what_we_know():
    n = Names(pools(), book(), labels_path=None, client=FakeNfd())
    assert n.of([POOL, A1], lookup=False) == {POOL: {"name": "Tinyman ALGO/USDC pool", "kind": "pool"}}
    assert n.stats()["queued"] == 0


def test_ingest_names_a_messages_people_and_looks_up_only_people(tmp_path):
    from adx.ingest import Ingest

    ing = Ingest(None, tmp_path, 0)
    ing.names._client = FakeNfd()
    ing.pools.add(Pool(POOL, PROTOCOL_TINYMAN_V2, 1002541853, USDC, ALGO))
    escrow = get_application_address(971388781)
    msg = {
        "trades": [{"trader": A1}],
        "events": [{"actor": A2, "to": POOL}, {"actor": A2, "escrow": escrow}],
        "donate": {"recent": [{"sender": A3}]},
    }
    got = ing.names_of(msg)
    assert set(got) == {POOL, escrow}
    assert set(ing.names._queue) == {A1, A2, A3}     # the escrow isn't looked up
    ing.names._queue.clear()
    ing.names_of(msg, lookup=False)
    assert not ing.names._queue
