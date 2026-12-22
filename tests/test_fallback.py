"""The fallback node: read only while the source is paused, given up on
gently when it fails, and never asked in a tight loop."""

import asyncio
from datetime import UTC, datetime

import httpx
import pytest

from adx import ingest as ingest_mod
from adx.chain import algod as algod_mod
from adx.chain.algod import Algod, BudgetExhausted, Usage
from adx.ingest import Ingest

NOON = datetime(2026, 12, 3, 12, 0, tzinfo=UTC).timestamp()


class Node:
    """A scripted algod: blocks `first`..`tip`, or one status for all."""

    def __init__(self, name: str, tip: int = 100, first: int = 1):
        self.name, self.tip, self.first = name, tip, first
        self.fail: int | Exception | None = None
        self.asked: list[str] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.asked.append(path)
        if isinstance(self.fail, Exception):
            raise self.fail
        if self.fail is not None:
            return httpx.Response(self.fail, text="no")
        if path.startswith("/v2/status"):
            return httpx.Response(200, json={"last-round": self.tip})
        rnd = int(path.rsplit("/", 1)[1])
        if not self.first <= rnd <= self.tip:
            return httpx.Response(404)
        return httpx.Response(200, content=f"{self.name}:{rnd}".encode())


@pytest.fixture
def clock(monkeypatch):
    now = [NOON]
    monkeypatch.setattr(algod_mod.time, "time", lambda: now[0])
    return now


@pytest.fixture
def slept(monkeypatch):
    out = []
    real = asyncio.sleep

    async def sleep(s):
        out.append(s)
        await real(0)

    monkeypatch.setattr(algod_mod.asyncio, "sleep", sleep)
    return out


def pair(source: Node, spare: Node, usage: Usage | None = None) -> Algod:
    return Algod("https://source.test", usage=usage, transport=httpx.MockTransport(source),
                 fallback=Algod("https://spare.test", "secret",
                                transport=httpx.MockTransport(spare)))


async def test_a_refused_source_is_replaced_until_it_answers(clock, slept):
    source, spare = Node("source"), Node("spare")
    a = pair(source, spare)
    assert await a.block(7) == b"source:7"
    assert not spare.asked and not a.on_fallback       # never asked while the source answers
    source.fail = 403
    assert await a.block(8) == b"spare:8"              # the very read that was refused
    assert a.on_fallback
    n = len(source.asked)
    assert await a.block(9) == b"spare:9"
    assert len(source.asked) == n                      # paused: the source isn't asked
    clock[0] = a.usage.refused_until + 1               # one try per pause, each twice the last
    assert await a.block(10) == b"spare:10"
    assert len(source.asked) == n + 1
    assert a.usage.refused_until == clock[0] + 600
    source.fail = None
    clock[0] = a.usage.refused_until + 1
    assert await a.block(11) == b"source:11"
    assert not a.on_fallback
    assert a.usage.requests == 4 and a.fallback.usage.requests == 3   # metered apart
    await a.close()


async def test_a_daily_cap_goes_to_the_fallback_too(clock, slept):
    source, spare = Node("source"), Node("spare")
    a = pair(source, spare, Usage(max_requests=1))
    assert await a.block(1) == b"source:1"
    assert await a.block(2) == b"spare:2"
    clock[0] = NOON + 86400                            # the next UTC day
    assert await a.block(3) == b"source:3"
    await a.close()


@pytest.mark.parametrize("fail", [httpx.ConnectError("down"), httpx.ReadTimeout("slow"),
                                  401, 403, 503])
async def test_a_failing_fallback_pauses_briefly_and_names_no_address(clock, slept, fail):
    source, spare = Node("source"), Node("spare")
    a = pair(source, spare)
    source.fail, spare.fail = 403, fail
    with pytest.raises(BudgetExhausted) as e:
        await a.block(5)
    assert e.value.until == NOON + Algod.FALLBACK_RETRY   # not the source's 5 min
    assert "spare" not in e.value.reason and "secret" not in e.value.reason
    assert not a.on_fallback
    if fail != 403:                                       # back: used at the next try
        spare.fail = None
        assert await a.block(5) == b"spare:5"
    await a.close()


async def test_a_round_the_fallback_dropped_waits_for_the_source(clock, slept):
    source, spare = Node("source", tip=5000), Node("spare", tip=5000, first=4000)
    a = pair(source, spare)
    source.fail = 403
    with pytest.raises(BudgetExhausted) as e:
        await a.block(3000)
    assert e.value.until == NOON + 300                    # the source's own pause
    assert await a.block(5001) is None                    # just not made yet
    await a.close()


async def test_reads_wait_a_moment_after_the_fallbacks_new_round(clock, slept):
    source, spare = Node("source"), Node("spare")
    a = pair(source, spare)
    await a.wait_after(99)
    assert slept == []
    source.fail = 403
    await a.wait_after(99)
    assert slept == [0.5]
    await a.close()


def test_403s_sent_side_by_side_count_once(clock):
    u = Usage()
    assert u.refused() == u.refused() == NOON + 300
    assert u.refusals == 1


async def test_the_follower_keeps_up_through_a_pause(tmp_path, monkeypatch):
    source, spare = Node("source", tip=20), Node("spare", tip=19)
    a = pair(source, spare)
    a._settle = 0
    ing = Ingest(a, tmp_path, 0, concurrency=2)
    took: list[tuple[int, bytes]] = []
    waits = []
    done = asyncio.Event()
    real = asyncio.sleep

    async def sleep(s):
        waits.append(s)
        if s == ingest_mod.NOT_YET_SECONDS:
            spare.tip += 1           # the fallback was a round behind; it catches up
        await real(0)

    async def handle(rnd, raw):
        took.append((rnd, raw))
        if rnd == 15:
            source.fail = 403
        if rnd == 20:
            done.set()
            await real(3600)

    async def start():
        return 12

    async def nothing():
        pass

    monkeypatch.setattr(ingest_mod.asyncio, "sleep", sleep)
    monkeypatch.setattr(ing, "_handle", handle)
    monkeypatch.setattr(ing, "_start_round", start)
    monkeypatch.setattr(ing.assets, "load_public_list", nothing)
    task = asyncio.create_task(ing.run())
    await asyncio.wait_for(done.wait(), 5)
    task.cancel()
    assert [r for r, _ in took] == list(range(12, 21))    # in order, none missed or twice
    assert took[-1][1] == b"spare:20"
    assert waits.count(ingest_mod.NOT_YET_SECONDS) == 1   # waited, didn't spin
    assert ing.paused_until is None                       # and never stopped
    await a.close()
