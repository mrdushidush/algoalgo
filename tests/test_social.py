"""People on the page (adx.social): hello, watching, likes, the per-IP cap,
visitors and humans a day, donations. On the SQLite store, and on Postgres
when ADX_TEST_DSN is set."""

import json
import os

import adx.config  # noqa: F401  (loads .env)

import pytest

from adx.social import (
    MAX_IDS_PER_IP, MAX_MSG_CHARS, MSG_BURST, PUBLIC_TOP, Abuse, Donation, PgSocialStore, Social,
    SqliteSocialStore, utc_today, visitor_hash,
)

FOLKS, GOBTC = 3203964481, 386192725
ADDR = "DONATE" + "A" * 52


def vid(i: int) -> str:
    return f"{i:032x}"


async def say(social, conn, **msg):
    return await social.handle(conn, json.dumps(msg))


async def _pg_store():
    """The test database's social tables, emptied (as conftest's `store`)."""
    from urllib.parse import urlparse

    from adx.db.store import Store

    dsn = os.environ.get("ADX_TEST_DSN")
    if not dsn:
        pytest.skip("ADX_TEST_DSN is not set")
    if not urlparse(dsn).path.rstrip("/").endswith("_test"):
        pytest.fail("ADX_TEST_DSN must name a database ending in _test: the tests empty it")
    try:
        pg = await Store.open(dsn)
    except Exception as e:
        pytest.skip(f"test database unreachable: {e}")
    async with pg._pool.acquire() as c:
        await c.execute("TRUNCATE social_watch, social_like, social_visit, donations")
    return pg


@pytest.fixture(params=["sqlite", "pg"])
async def social(request, tmp_path):
    pg = None
    if request.param == "sqlite":
        st = SqliteSocialStore(tmp_path / "social.sqlite3")
    else:
        pg = await _pg_store()
        st = PgSocialStore(pg._pool)
    sent = []
    s = Social(st, ADDR, known_asset=lambda a: a in (FOLKS, GOBTC), publish=sent.append)
    s.sent = sent
    await s.load()
    yield s
    await st.close()
    if pg is not None:
        await pg.close()


async def test_hello_then_watch_and_like(social):
    c = social.connect("1.1.1.1")
    assert await say(social, c, t="watch", asset=FOLKS) is None   # no hello yet: ignored
    assert social.watchers[FOLKS] == 0
    assert await say(social, c, t="hello", vid=vid(1)) == {"t": "me", "liked": []}
    assert social.online() == 1

    await say(social, c, t="watch", asset=FOLKS)
    await say(social, c, t="watch", asset=FOLKS)                  # a visitor counts once
    assert social.watchers[FOLKS] == 1
    assert social.watching() == {FOLKS: 1}
    await say(social, c, t="watch", asset=None)
    assert social.watching() == {} and social.watchers[FOLKS] == 1

    assert await say(social, c, t="like", asset=FOLKS, on=True) == {
        "t": "liked", "asset": FOLKS, "on": True, "n": 1}
    assert (await say(social, c, t="like", asset=FOLKS, on=True))["n"] == 1   # still one
    assert social.public()["likes"] == {FOLKS: 1}

    # The same visitor in another tab: one person, and their like comes back.
    c2 = social.connect("1.1.1.1")
    assert await say(social, c2, t="hello", vid=vid(1)) == {"t": "me", "liked": [FOLKS]}
    assert social.online() == 1
    assert (await say(social, c2, t="like", asset=FOLKS, on=False))["n"] == 0
    assert social.public()["likes"] == {}
    social.disconnect(c)
    social.disconnect(c2)
    assert social.online() == 0


async def test_counts_survive_a_restart(social):
    c = social.connect("1.1.1.1")
    await say(social, c, t="hello", vid=vid(2))
    await say(social, c, t="watch", asset=GOBTC)
    await say(social, c, t="like", asset=GOBTC, on=True)
    again = Social(social.store, ADDR)
    await again.load()
    assert again.watchers[GOBTC] == 1 and again.likes[GOBTC] == 1


async def test_bad_messages_are_ignored(social):
    c = social.connect("1.1.1.1")
    for bad in ("not json", "[1]", json.dumps({"t": "hello", "vid": "XYZ"}),
                json.dumps({"t": "hello", "vid": vid(3) + "0"})):
        assert await social.handle(c, bad) is None
    assert c.vh is None
    await say(social, c, t="hello", vid=vid(3))
    for asset in (12345, -1, True, "3203964481", 2**64):         # unknown, junk
        await say(social, c, t="watch", asset=asset)
        await say(social, c, t="like", asset=asset, on=True)
    assert not social.watchers and not social.likes
    assert await say(social, c, t="hello", vid=vid(4)) is None    # one id per connection


async def test_one_ip_counts_with_a_capped_number_of_ids(social):
    conns = []
    for i in range(MAX_IDS_PER_IP + 5):
        c = social.connect("6.6.6.6")
        await say(social, c, t="hello", vid=vid(100 + i))
        await say(social, c, t="like", asset=FOLKS, on=True)
        conns.append(c)
    assert social.likes[FOLKS] == MAX_IDS_PER_IP
    # Over the cap the page still works: the reply just doesn't move the count.
    assert (await say(social, conns[-1], t="like", asset=FOLKS, on=True))["n"] == MAX_IDS_PER_IP
    c = social.connect("7.7.7.7")                                 # another IP counts
    await say(social, c, t="hello", vid=vid(999))
    await say(social, c, t="like", asset=FOLKS, on=True)
    assert social.likes[FOLKS] == MAX_IDS_PER_IP + 1


async def test_a_flood_from_one_connection_is_cut_off(social):
    c = social.connect("1.1.1.1")
    await say(social, c, t="hello", vid=vid(5))
    # Past the burst, messages are dropped...
    replies = [await say(social, c, t="like", asset=FOLKS, on=bool(i % 2))
               for i in range(2 * MSG_BURST - 1)]
    assert sum(r is not None for r in replies) < MSG_BURST
    # ...and another burst's worth dropped closes the connection.
    with pytest.raises(Abuse):
        await say(social, c, t="like", asset=FOLKS, on=True)


async def test_a_long_message_closes_the_connection(social):
    c = social.connect("1.1.1.1")
    with pytest.raises(Abuse):
        await social.handle(c, json.dumps({"t": "hello", "vid": "0" * MAX_MSG_CHARS}))
    # A newline after a valid id isn't a valid id.
    assert await social.handle(c, json.dumps({"t": "hello", "vid": vid(6) + "\n"})) is None


async def test_public_maps_carry_the_top_assets_only(social):
    for a in range(1, PUBLIC_TOP + 51):
        social.watchers[a] = a
        social.likes[a] = a
    pub = social.public()
    assert len(pub["watchers"]) == len(pub["likes"]) == PUBLIC_TOP
    assert min(pub["likes"]) == 51 and max(pub["likes"]) == PUBLIC_TOP + 50


async def test_ids_past_the_ip_cap_arent_counted_online(social):
    for i in range(MAX_IDS_PER_IP + 3):
        c = social.connect("7.7.7.7")
        await say(social, c, t="hello", vid=vid(300 + i))
        await say(social, c, t="watch", asset=FOLKS)
    assert social.online() == MAX_IDS_PER_IP
    assert social.watching() == {FOLKS: MAX_IDS_PER_IP}


async def test_visitors_and_humans_a_day(social):
    for i, human in enumerate((True, False, True)):
        c = social.connect(f"10.0.0.{i}")
        await say(social, c, t="hello", vid=vid(200 + i))
        if human:
            await say(social, c, t="human")
            await say(social, c, t="human")
    (day,) = (await social.stats())["days"]
    assert (day["visitors"], day["humans"]) == (3, 2)
    assert day["day"] == utc_today().isoformat()


async def test_donations_count_once_and_skip_dust(social):
    d1 = Donation(1000, 50, 1_800_000_000, "SENDERA", 0, 25.0, 2.5)
    d2 = Donation(1001, 50, 1_800_000_000, "SENDERB", 31566704, 10.0, 10.0)
    dust = Donation(1002, 50, 1_800_000_000, "SPAM", 0, 0.001, 0.0001)
    assert await social.record_donations([d1, d2, dust]) == [d1, d2]
    assert await social.record_donations([d1]) == []             # the round read again
    pub = social.donate_public()
    assert (pub["raisedAlgo"], pub["raisedUsd"], pub["supporters"], pub["count"]) == (25.0, 12.5, 2, 2)
    assert [r["id"] for r in pub["recent"]] == [1001, 1000]       # newest first
    assert social.sent[-1]["t"] == "donate"
    again = Social(social.store, ADDR)
    await again.load()
    assert again.donate_public()["raisedUsd"] == 12.5 and again.donate_public()["supporters"] == 2


def test_no_address_no_support_panel(tmp_path):
    s = Social(SqliteSocialStore(tmp_path / "s.sqlite3"))
    assert s.donate_public() is None


def test_visitor_hash_is_short_and_stable():
    assert visitor_hash(vid(1)) == visitor_hash(vid(1)) != visitor_hash(vid(2))
    assert len(visitor_hash(vid(1))) == 16
