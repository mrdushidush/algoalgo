"""The algod client's daily meter: caps, the day rolling over, a 403 that
pauses us (longer for each in a row), and bytes counted as received."""

from datetime import UTC, datetime

import httpx
import pytest

from adx.chain import algod as algod_mod
from adx.chain.algod import Algod, BudgetExhausted, Usage

NOON = datetime(2026, 12, 3, 12, 0, tzinfo=UTC).timestamp()


@pytest.fixture
def clock(monkeypatch):
    now = [NOON]
    monkeypatch.setattr(algod_mod.time, "time", lambda: now[0])
    return now


def test_caps_pause_until_utc_midnight_and_the_next_day_starts_fresh(clock):
    u = Usage(max_requests=3, max_bytes=1000)
    u.add(100)
    u.add(100)
    u.check()
    u.add(100)
    with pytest.raises(BudgetExhausted) as e:
        u.check()
    assert e.value.until == datetime(2026, 12, 4, tzinfo=UTC).timestamp()
    clock[0] = NOON + 86400
    u.check()  # a new UTC day
    assert (u.requests, u.bytes) == (0, 0)
    u.add(1000)
    with pytest.raises(BudgetExhausted):
        u.check()  # the byte cap


def test_a_restart_keeps_the_days_usage(clock):
    u = Usage(max_requests=10)
    u.seed(datetime(2026, 12, 3).date(), 9, 5)
    u.check()
    u.add(0)
    with pytest.raises(BudgetExhausted):
        u.check()
    v = Usage()
    v.seed(datetime(2026, 12, 2).date(), 9, 5)  # yesterday's doesn't count
    assert v.requests == 0


async def test_a_403_pauses_without_sending_more_and_backs_off(clock):
    sent = []
    refuse = [True]

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(request.url.path)
        if request.url.path == "/v2/status" or not refuse[0]:
            return httpx.Response(200, json={"last-round": 5})
        return httpx.Response(403, text="Daily free API quota exceeded")

    a = Algod("https://example.test", transport=httpx.MockTransport(handler))
    assert await a.last_round() == 5
    assert a.usage.bytes > 0 and a.usage.requests == 1
    with pytest.raises(BudgetExhausted) as e:
        await a.block(7)
    assert e.value.until == NOON + 300      # 5 min, not to 00:00 UTC
    with pytest.raises(BudgetExhausted):
        await a.last_round()  # refused locally: nothing sent
    assert sent == ["/v2/status", "/v2/blocks/7"]
    # 403s in a row: each pause twice the last, up to an hour.
    pauses = []
    for _ in range(6):
        clock[0] = a.usage.refused_until + 1
        with pytest.raises(BudgetExhausted) as e:
            await a.block(7)
        pauses.append(e.value.until - clock[0])
    assert pauses == [600, 1200, 2400, 3600, 3600, 3600]
    # An answer ends the run: the next 403 pauses 5 min again.
    clock[0] = a.usage.refused_until + 1
    assert await a.last_round() == 5
    with pytest.raises(BudgetExhausted) as e:
        await a.block(7)
    assert e.value.until == clock[0] + 300
    refuse[0] = False
    clock[0] = e.value.until + 1
    assert await a.block(7) is not None
    await a.close()


async def test_bytes_are_counted_as_received(clock):
    body = b"x" * 5000

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=body)

    a = Algod("https://example.test", transport=httpx.MockTransport(handler))
    assert await a.block(1) == body
    assert a.usage.bytes == 5000
    await a.close()


async def test_requests_are_paced(monkeypatch):
    slept = []

    async def sleep(s):
        slept.append(round(s, 3))

    t = [100.0]
    monkeypatch.setattr(algod_mod.time, "monotonic", lambda: t[0])
    monkeypatch.setattr(algod_mod.asyncio, "sleep", sleep)
    a = Algod("https://example.test", max_rate=4,
              transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"last-round": 5})))
    for _ in range(3):
        await a.last_round()           # the clock stands still: each waits its turn
    assert slept == [0.25, 0.5]
    t[0] += 10                         # idle a while: no debt carried over
    await a.last_round()
    assert slept == [0.25, 0.5]
    await a.close()
