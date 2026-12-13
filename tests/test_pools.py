"""Which apps count as Pact pools, and what a pool can do to ALGO/USD."""

import os
from pathlib import Path

import pytest
from algosdk import encoding
from algosdk.logic import get_application_address

import adx.pipeline as pipeline
from adx.chain.block import unpack_block
from adx.decode.swap import PROTOCOL_PACT, PROTOCOL_TINYMAN_V2, Swap
from adx.ingest import TINYMAN_VALIDATOR, USDC_ALGO_POOL
from adx.market.assets import ALGO, USDC, AssetBook
from adx.market.pact_legacy import LEGACY_POOLS
from adx.market.pools import (FIRST_FACTORY_APP, PACT_FACTORIES, PactApps, PoolBook,
                              pact_made)
from adx.market.prices import Prices, algo_usd

BLOCKS = Path(__file__).parent / "fixtures" / "blocks"
FACTORY = get_application_address(PACT_FACTORIES[0])
STRANGER = get_application_address(4_242_424_242)
REAL_PACT = 1073557308      # Pact's ALGO/USDC pool, made by the factory
FAKE = 4_242_424_242        # an app anyone can deploy today


def config(a: int, b: int) -> bytes:
    return a.to_bytes(8, "big") + b.to_bytes(8, "big") + bytes(8)


class StubAlgod:
    def __init__(self, apps: dict[int, dict]):
        self.apps = apps
        self.reads = 0

    async def application(self, app_id):
        self.reads += 1
        return self.apps.get(app_id)

    async def asset(self, aid):
        return {"params": {"unit-name": "USDC" if aid == USDC else f"A{aid}",
                           "name": "x", "decimals": 6, "total": 10**15}}


def pact_app(creator: str, a: int = ALGO, b: int = USDC, **extra) -> dict:
    return {"creator": creator,
            "global": {"CONFIG": config(a, b), "A": 1, "B": 1, "LTID": 1, **extra}}


def test_pact_made_by_the_factory_or_the_legacy_list():
    assert pact_made(REAL_PACT, FACTORY)
    assert pact_made(2901990896, "PACTFIIFTBWHD52WFMKTSCDZWFVWZK4ZDSWIZHMROZLYD5PZFA4TLCWP7I")
    assert not pact_made(FAKE, STRANGER)
    # Before the factory the creator says nothing; the list decides.
    assert 661744776 in LEGACY_POOLS and pact_made(661744776, STRANGER)
    assert 621176566 not in LEGACY_POOLS  # holds less than it claims
    assert not pact_made(621176566, FACTORY)
    assert all(a < FIRST_FACTORY_APP for a in LEGACY_POOLS) and len(LEGACY_POOLS) == 518


async def test_kind_needs_pacts_keys_and_maker_and_reads_once():
    algod = StubAlgod({
        REAL_PACT: pact_app(FACTORY),
        FAKE: pact_app(STRANGER),
        2901990896: pact_app("PACTFIIFTBWHD52WFMKTSCDZWFVWZK4ZDSWIZHMROZLYD5PZFA4TLCWP7I",
                             USDC, 672913181, INITIAL_A=1),
        1073557309: {"creator": FACTORY, "global": {"CONFIG": b"\x01", "A": 1, "B": 1,
                                                    "LTID": 1}},
    })
    pact = PactApps(algod)
    assert await pact.kind(REAL_PACT) == PactApps.CP
    assert pact.assets(REAL_PACT) == (ALGO, USDC)
    assert await pact.kind(FAKE) is None and pact.assets(FAKE) is None
    assert await pact.kind(2901990896) == PactApps.STABLE
    assert await pact.kind(1073557309) is None   # a CONFIG too short to name two assets
    assert await pact.kind(999) is None          # no such app
    reads = algod.reads
    await pact.kind(REAL_PACT)
    await pact.kind(FAKE)
    assert algod.reads == reads


def swap(order, reserves) -> Swap:
    return Swap(round=1, timestamp=0, offset=0, group="", top_index=0, protocol_id=PROTOCOL_PACT,
                pool="p", app_id=REAL_PACT, trader="t", executor=None, via_app=None,
                asset_in=order[0], amount_in=1, asset_out=order[1], amount_out=1,
                reserves=dict(reserves), order=tuple(order))


def test_pact_order_keys_reserves_by_the_pools_config():
    s = swap((ALGO, USDC), {ALGO: 5, USDC: 7})
    assert pipeline.pact_order(s, (ALGO, USDC)) and s.reserves == {ALGO: 5, USDC: 7}
    # Named the other way round, "A" (the first) is still the primary's reserve.
    s = swap((USDC, ALGO), {USDC: 5, ALGO: 7})
    assert pipeline.pact_order(s, (ALGO, USDC)) and s.reserves == {ALGO: 5, USDC: 7}
    assert not pipeline.pact_order(swap((ALGO, 386192725), {}), (ALGO, USDC))
    assert not pipeline.pact_order(swap((ALGO, USDC), {}), None)


def forged_block(rnd: int, ts: int, tc: int) -> dict:
    """A look-alike's "swap": 1 unit each way, claiming 1e9 ALGO vs 1e11 USDC."""
    attacker = os.urandom(32)
    app_addr = encoding.decode_address(get_application_address(FAKE))
    grp = os.urandom(32)
    pay = {"txn": {"type": "pay", "snd": attacker, "rcv": app_addr, "amt": 1, "grp": grp}}
    call = {
        "txn": {"type": "appl", "snd": attacker, "apid": FAKE, "grp": grp,
                "apaa": [b"SWAP", b"\x00" * 8], "apas": [ALGO, USDC]},
        "dt": {"gd": {"A": {"at": 2, "ui": 10**15}, "B": {"at": 2, "ui": 10**17}},
               "itx": [{"txn": {"type": "axfer", "snd": app_addr, "arcv": attacker,
                                "xaid": USDC, "aamt": 1}}]},
    }
    return {"block": {"rnd": rnd, "ts": ts, "tc": tc, "txns": [pay, call]}}


async def test_a_look_alike_pact_app_cant_set_prices(monkeypatch):
    algod = StubAlgod({REAL_PACT: pact_app(FACTORY), FAKE: pact_app(STRANGER)})
    assets = AssetBook(algod, None)
    pools = PoolBook()
    prices = Prices(pools, lambda a: assets.get(a).decimals if assets.get(a) else 0)
    proc = pipeline.Processor(assets, pools, PactApps(algod), prices)
    pools.seed(USDC_ALGO_POOL, PROTOCOL_TINYMAN_V2, TINYMAN_VALIDATOR,
               {ALGO: 8_638_764_598_784, USDC: 1_032_332_000_000})
    await assets.ensure([USDC])
    prices.refresh()

    real = unpack_block((BLOCKS / "67546979.msgpack").read_bytes())
    monkeypatch.setattr(pipeline, "unpack_block", lambda raw: raw)
    d = await proc.process(67546979, real)
    assert any(s.app_id == REAL_PACT for s in d.swaps)
    before = prices.algo_usd
    assert 0.098 < before < 0.099  # that round's own Tinyman and Pact swaps set it

    hdr = real["block"]
    d = await proc.process(67546980, forged_block(67546980, hdr["ts"] + 3, hdr["tc"] + 2))
    assert d.swaps == [] and d.ticks == []
    assert prices.algo_usd == before
    assert get_application_address(FAKE) not in pools.pools


def test_algo_usd_ignores_a_pool_far_from_the_median():
    deep = (0.1195, 8_600_000e6)
    assert algo_usd([deep]) == pytest.approx(0.1195)
    # Real pools near each other: the ALGO-weighted mean.
    assert algo_usd([deep, (0.1200, 400_000e6)]) == pytest.approx(
        (0.1195 * 8_600_000 + 0.1200 * 400_000) / 9_000_000)
    # One pool claiming a wild price can't move it, however deep it claims to be,
    # unless it claims more than half the ALGO.
    assert algo_usd([deep, (99.0, 8_000_000e6)]) == pytest.approx(0.1195)
    assert algo_usd([deep, (0.0001, 50_000e6), (99.0, 50_000e6)]) == pytest.approx(0.1195)


HOG = 3178895177
STAMM_V2_ALGO_HOG = 3797658062        # in fixture block 67821245


def stamm_app(creator: str, aa: int = ALGO, ab: int = HOG) -> dict:
    return {"creator": creator, "global": {"aa": aa, "ab": ab, "xa": 1, "xb": 1, "m": 14}}


async def test_stamm_kind_needs_a_stamm_factory_as_maker_and_reads_once():
    from adx.decode.swap import PROTOCOL_STAMM_V1, PROTOCOL_STAMM_V2
    from adx.market.pools import STAMM_FACTORIES, StammApps

    v1, v2 = (get_application_address(a) for a in sorted(STAMM_FACTORIES))
    algod = StubAlgod({
        3544865492: stamm_app(v1, 1284444444, HOG),
        STAMM_V2_ALGO_HOG: stamm_app(v2),
        FAKE: stamm_app(STRANGER),
        4_242_424_243: {"creator": v2, "global": {"aa": HOG, "ab": ALGO, "xa": 1, "xb": 1}},
        4_242_424_244: {"creator": v2, "global": {"aa": ALGO, "ab": HOG}},   # no reserves
    })
    stamm = StammApps(algod)
    assert await stamm.kind(3544865492) == PROTOCOL_STAMM_V1
    assert stamm.assets(3544865492) == (1284444444, HOG)
    assert await stamm.kind(STAMM_V2_ALGO_HOG) == PROTOCOL_STAMM_V2
    assert await stamm.kind(FAKE) is None and stamm.assets(FAKE) is None
    assert await stamm.kind(4_242_424_243) is None     # its pair the wrong way round
    assert await stamm.kind(4_242_424_244) is None
    assert await stamm.kind(999) is None               # no such app
    reads = algod.reads
    await stamm.kind(STAMM_V2_ALGO_HOG)
    await stamm.kind(FAKE)
    assert algod.reads == reads


async def stamm_processor(apps: dict[int, dict], monkeypatch, with_stamm: bool = True):
    from adx.market.pools import StammApps

    algod = StubAlgod(apps)
    assets = AssetBook(algod, None)
    pools = PoolBook()
    prices = Prices(pools, lambda a: assets.get(a).decimals if assets.get(a) else 0)
    proc = pipeline.Processor(assets, pools, PactApps(algod), prices,
                              stamm=StammApps(algod) if with_stamm else None)
    monkeypatch.setattr(pipeline, "unpack_block", lambda raw: raw)
    return proc, pools


async def test_a_stamm_swap_counts_only_from_a_pool_a_factory_made(monkeypatch):
    from adx.decode.swap import PROTOCOL_STAMM_V2
    from adx.market.pools import STAMM_FACTORIES

    blk = unpack_block((BLOCKS / "67821245.msgpack").read_bytes())
    pool = get_application_address(STAMM_V2_ALGO_HOG)
    v2 = get_application_address(max(STAMM_FACTORIES))

    proc, pools = await stamm_processor({STAMM_V2_ALGO_HOG: stamm_app(v2)}, monkeypatch)
    d = await proc.process(67821245, blk)
    (s,) = [x for x in d.swaps if x.app_id == STAMM_V2_ALGO_HOG]
    assert s.protocol_id == PROTOCOL_STAMM_V2
    p = pools.pools[pool]
    assert (p.asset_a, p.reserve_a, p.asset_b, p.reserve_b) == (HOG, 23133534215, ALGO, 53632458888)

    # The same call on an app nobody's factory made, or on a pool of another
    # pair, or with no registry at all: not a swap.
    for apps, with_stamm in (({STAMM_V2_ALGO_HOG: stamm_app(STRANGER)}, True),
                             ({STAMM_V2_ALGO_HOG: stamm_app(v2, ALGO, USDC)}, True),
                             ({STAMM_V2_ALGO_HOG: stamm_app(v2)}, False)):
        proc, pools = await stamm_processor(apps, monkeypatch, with_stamm)
        d = await proc.process(67821245, blk)
        assert all(x.app_id != STAMM_V2_ALGO_HOG for x in d.swaps)
        assert pool not in pools.pools
