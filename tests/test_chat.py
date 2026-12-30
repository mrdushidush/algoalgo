"""The live chat (adx.chat): handles, what a message may hold, posting and
its limits, reports, moderators, history across a restart, the 30-day purge.
On the SQLite store, and on Postgres when ADX_TEST_DSN is set."""

import json
import os
import time

import adx.config  # noqa: F401  (loads .env)

import pytest

import adx.chat as chat_mod
from adx.chat import (
    HISTORY, MAX_CHARS, REPORTS_TO_HIDE, Chat, PgChatStore, SqliteChatStore, Tickers,
    _word_hash, blocked_word, clean_body, find_link, handle,
)
from adx.social import Abuse, Social, SqliteSocialStore, visitor_hash

HOG, FAKE_HOG, FOLKS = 3178895177, 999_000_001, 3203964481
KEY = "k" * 43


def vid(i: int) -> str:
    return f"{i:032x}"


async def say(social, conn, **msg):
    return await social.handle(conn, json.dumps(msg))


async def _pg_store():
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
        await c.execute("TRUNCATE chat_msg, chat_report, chat_mute, chat_key")
    return pg


class Clock:
    """time.monotonic for the chat's limits, moved by hand."""

    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


@pytest.fixture
def clock(monkeypatch):
    c = Clock()
    monkeypatch.setattr(chat_mod.time, "monotonic", c)
    return c


@pytest.fixture(params=["sqlite", "pg"])
async def room(request, tmp_path, clock):
    pg = None
    if request.param == "sqlite":
        st = SqliteChatStore(tmp_path / "chat.sqlite3")
    else:
        pg = await _pg_store()
        st = PgChatStore(pg._pool)
    sent = []
    tickers = {"hog": HOG, "folks": FOLKS, "btc": FAKE_HOG}
    chat = Chat(st, publish=sent.append, resolve=lambda t: tickers.get(t.casefold()),
                admin_key=KEY, vouched=lambda a: a != FAKE_HOG)
    await chat.load()
    social = Social(SqliteSocialStore(tmp_path / "social.sqlite3"), publish=sent.append)
    social.chat = chat
    social.sent = sent
    social.clock = clock
    yield social
    await social.store.close()
    await st.close()
    if pg is not None:
        await pg.close()


async def person(social, i: int, ip: str = "1.1.1.1", human: bool = True):
    c = social.connect(ip)
    me = await say(social, c, t="hello", vid=vid(i))
    if human:
        await say(social, c, t="human")
    return c, me


def posted(social) -> list[dict]:
    return [m["m"] for m in social.sent if m.get("t") == "chat"]


# --- pieces -------------------------------------------------------------------

def test_a_handle_is_stable_and_reads_like_a_name():
    vh = visitor_hash(vid(1))
    h = handle(vh, b"k")
    assert h == handle(vh, b"k") and h != handle(visitor_hash(vid(2)), b"k")
    assert h != handle(vh, b"other")      # only who holds the key can work it out
    adj, animal, tag = h.split("-")
    assert adj in chat_mod.ADJECTIVES and animal in chat_mod.ANIMALS and len(tag) == 4


def test_text_is_cleaned_to_one_line():
    assert clean_body("  hi\n\tthere  ") == "hi there"
    # Bidi overrides, zero-width characters and controls go.
    assert clean_body("ab‮dc​x\x07") == "abdcx"
    # Stacked combining marks are cut to two.
    assert clean_body("q" + "́" * 30) == "q́́"
    assert clean_body("gm ☀️ 🐋") == "gm ☀️ 🐋"


@pytest.mark.parametrize("text", [
    "go to https://pera-airdrop.example now", "www.scam.io", "claim at pera.app",
    "dm t.me/support", "bit.ly/x", "join discord.gg/abc", "PERA.APP", "pera[.]app",
    "pera (dot) app", "pera dot app", "pera．app", "send it to 10.0.0.1", "xn--pera-abc.com",
    "help@support.com", "folks.finance", "algoalgo.algo.xyz",
])
def test_links_are_found(text):
    assert find_link(text) is not None


@pytest.mark.parametrize("text", [
    "$HOG up 5.2% today", "e.g. this one", "i.e. that", "send it to alice.algo",
    "1.5 ALGO", "wait...lol", "U.S. markets", "v2.0 is out", "goBTC at 0.25", "ratio:/",
    "it's 3:30", "price $0.002",
])
def test_ordinary_text_is_no_link(text):
    assert find_link(text) is None


def test_blocked_words_are_matched_through_spelling_tricks():
    blocked = frozenset({_word_hash("badword")})
    for text in ("a BADWORD here", "b4dw0rd", "badwords!", "baaadword", "x $badword"):
        assert blocked_word(text, blocked), text
    for text in ("badminton", "a good word", "bad word"):
        assert not blocked_word(text, blocked), text
    # The real list is hashes only, 16 hex characters each.
    assert chat_mod.BLOCKED and all(len(h) == 16 for h in chat_mod.BLOCKED)


def test_a_ticker_is_read_into_one_asset():
    assets = [(HOG, "HOG", True), (FAKE_HOG, "HOG", False), (FOLKS, "FOLKS", True),
              (5, "DUP", False), (6, "DUP", False), (0, "ALGO", True)]
    depth = {5: 10.0, 6: 900.0}
    t = Tickers(lambda: assets, lambda a: depth.get(a, 0.0))
    assert t.resolve("hog") == HOG            # the listed one, whatever its depth
    assert t.resolve("Folks") == FOLKS
    assert t.resolve("DUP") == 6              # none listed: the deepest
    assert t.resolve("ALGO") == 0
    assert t.resolve("NOPE") is None
    assert chat_mod.TICKER.findall("$HOG and $goBTC, not $100 or $5k or $hog_") == ["HOG", "goBTC"]


# --- the room -------------------------------------------------------------------

async def test_hello_brings_the_room_and_a_post_reaches_everyone(room):
    c, me = await person(room, 1)
    assert me["chat"] == {"you": room.chat.name(c.vh), "can": True, "mod": False, "muted": None, "msgs": []}
    assert await say(room, c, t="chat-say", txt="  gm  $HOG and $hog, $nope  ") is None
    [m] = posted(room)
    assert m["txt"] == "gm $HOG and $hog, $nope" and m["h"] == room.chat.name(c.vh)
    assert m["a"] == {"HOG": HOG, "hog": HOG} and "mod" not in m and "u" not in m
    # Someone arriving later gets it with their hello.
    _, me2 = await person(room, 2)
    assert [x["txt"] for x in me2["chat"]["msgs"]] == ["gm $HOG and $hog, $nope"]


async def test_a_ticker_read_as_an_unlisted_asset_is_marked(room):
    # $BTC is only some unlisted token here: the page may show Bitcoin instead.
    c, _ = await person(room, 1)
    assert await say(room, c, t="chat-say", txt="$BTC or $HOG") is None
    [m] = posted(room)
    assert m["a"] == {"BTC": FAKE_HOG, "HOG": HOG} and m["u"] == ["BTC"]
    _, me2 = await person(room, 2)
    assert me2["chat"]["msgs"][0]["u"] == ["BTC"]


async def test_what_is_refused_and_why(room):
    c, _ = await person(room, 1)
    async def why(txt):
        r = await say(room, c, t="chat-say", txt=txt)
        room.clock.t += 10
        return r and r["why"]
    assert await why("x" * (MAX_CHARS + 1)) == "long"
    assert await why("claim at pera.app") == "link"
    assert await why("   ") is None and not posted(room)       # nothing to say: nothing
    assert await why("hello") is None
    assert await why("HELLO") == "dup"                          # its own last texts
    room.clock.t += chat_mod.REPEAT_SPAN
    assert await why("hello") is None                           # later it may again
    # Too soon after the last one.
    assert await say(room, c, t="chat-say", txt="one") is None
    assert (await say(room, c, t="chat-say", txt="two"))["why"] == "slow"
    # A page that never saw real input can't post; past the IP's id cap, read only.
    quiet, _ = await person(room, 2, human=False)
    assert (await say(room, quiet, t="chat-say", txt="hi"))["why"] == "human"
    for i in range(30):
        last, me = await person(room, 100 + i, ip="6.6.6.6")
    assert me["chat"]["can"] is False
    assert (await say(room, last, t="chat-say", txt="hi"))["why"] == "cap"


async def test_one_ip_posts_a_few_whatever_its_ids(room):
    whys = []
    for i in range(chat_mod.IP_BURST + 2):
        c, _ = await person(room, 10 + i, ip="2.2.2.2")
        r = await say(room, c, t="chat-say", txt=f"msg {i}")
        whys.append(r and r["why"])
    assert whys[:chat_mod.IP_BURST] == [None] * chat_mod.IP_BURST
    assert whys[chat_mod.IP_BURST:] == ["slow", "slow"]


async def test_three_reports_hide_a_message(room):
    author, _ = await person(room, 1)
    await say(room, author, t="chat-say", txt="buy my coin")
    [m] = posted(room)
    assert await say(room, author, t="chat-report", id=m["id"]) is None   # not one's own
    for i in range(REPORTS_TO_HIDE):
        r, _ = await person(room, 20 + i, ip=f"3.3.3.{i}")
        assert await say(room, r, t="chat-report", id=m["id"]) == {"t": "chat-reported", "id": m["id"]}
        if i == 0:   # a second report from the same visitor counts once
            assert await say(room, r, t="chat-report", id=m["id"])
        hidden = [x for x in room.sent if x.get("t") == "chat-hide"]
        assert bool(hidden) == (i == REPORTS_TO_HIDE - 1)
    assert hidden == [{"t": "chat-hide", "ids": [m["id"]]}]
    _, me = await person(room, 30)
    assert me["chat"]["msgs"] == []
    # Hidden survives a restart.
    again = Chat(room.chat.store)
    await again.load()
    assert not again.recent


async def test_one_person_with_many_ids_cant_report_a_message_away(room):
    author, _ = await person(room, 1)
    await say(room, author, t="chat-say", txt="an honest question")
    [m] = posted(room)
    for i in range(REPORTS_TO_HIDE * 3):
        r, _ = await person(room, 50 + i, ip="7.7.7.7")
        assert await say(room, r, t="chat-report", id=m["id"])
    assert not [x for x in room.sent if x.get("t") == "chat-hide"]
    for i in range(REPORTS_TO_HIDE - 1):        # with two other networks, it goes
        r, _ = await person(room, 80 + i, ip=f"7.7.8.{i}")
        await say(room, r, t="chat-report", id=m["id"])
    assert room.sent[-1] == {"t": "chat-hide", "ids": [m["id"]]}
    assert not room.chat._report_nets


async def test_a_name_is_the_servers_and_survives_a_restart(room):
    c, me = await person(room, 1)
    name = me["chat"]["you"]
    assert name != handle(c.vh, b"")            # not to be worked out from the id alone
    again = Chat(room.chat.store)
    await again.load()
    assert again.name(c.vh) == name


async def test_a_command_or_the_key_is_never_posted(room):
    c, _ = await person(room, 1)
    for txt in (f"/Mod {KEY}", f"/mod {KEY} x", "/help", f"mod {KEY}", f"  / mod {KEY}", KEY):
        assert (await say(room, c, t="chat-say", txt=txt))["why"] == "cmd", txt
        room.clock.t += 10
    assert not posted(room)
    assert await say(room, c, t="chat-say", txt="HOG/ALGO and 1/2") is None


async def test_ids_made_in_advance_are_held_after_the_second_mute(room):
    ids = [(await person(room, 60 + i, ip="4.4.4.9"))[0] for i in range(4)]
    for i, c in enumerate(ids):
        await say(room, c, t="chat-say", txt=f"hello {i}")
        room.clock.t += 10
    msgs = posted(room)
    mod, _ = await person(room, 2, ip="5.5.5.5")
    await say(room, mod, t="chat-mod", op="auth", key=KEY)
    # One muted, and then banned: the others there still post, as neighbours do.
    await say(room, mod, t="chat-mod", op="mute", id=msgs[0]["id"], hours=1)
    await say(room, mod, t="chat-mod", op="ban", id=msgs[0]["id"])
    assert await say(room, ids[1], t="chat-say", txt="me again") is None
    # A second one muted: the address is closed, to all who posted there too.
    await say(room, mod, t="chat-mod", op="mute", id=msgs[1]["id"], hours=1)
    assert (await say(room, ids[2], t="chat-say", txt="and again"))["why"] == "held"
    elsewhere, _ = await person(room, 70, ip="4.4.5.1")
    assert await say(room, elsewhere, t="chat-say", txt="hi") is None
    # Lifting a mute opens it.
    await say(room, mod, t="chat-mod", op="unmute", id=msgs[1]["id"])
    assert await say(room, ids[3], t="chat-say", txt="thanks") is None


async def test_moderators_hide_mute_and_ban(room):
    # Someone who shares the spammer's address (a carrier's NAT) and posted before.
    neighbour, _ = await person(room, 9, ip="4.4.4.4")
    await say(room, neighbour, t="chat-say", txt="hi all")
    spammer, _ = await person(room, 1, ip="4.4.4.4")
    await say(room, spammer, t="chat-say", txt="first")
    room.clock.t += 10
    await say(room, spammer, t="chat-say", txt="second")
    _, first, second = posted(room)

    mod, _ = await person(room, 2, ip="5.5.5.5")
    assert await say(room, mod, t="chat-mod", op="hide", id=first["id"]) is None   # not yet a mod
    assert await say(room, mod, t="chat-mod", op="auth", key=KEY) == {"t": "chat-you", "mod": True}
    assert mod.mod

    assert (await say(room, mod, t="chat-mod", op="hide", id=first["id"]))["op"] == "hide"
    assert room.sent[-1] == {"t": "chat-hide", "ids": [first["id"]]}

    r = await say(room, mod, t="chat-mod", op="mute", id=second["id"], hours=1)
    assert r == {"t": "chat-modded", "op": "mute", "id": second["id"], "h": room.chat.name(spammer.vh)}
    room.clock.t += 10
    refused = await say(room, spammer, t="chat-say", txt="third")
    assert refused["why"] == "muted" and refused["until"] > time.time()
    # A new id from the same address is held too (memory only, a day at most)...
    fresh, me = await person(room, 3, ip="4.4.4.4")
    assert me["chat"]["muted"] and (await say(room, fresh, t="chat-say", txt="hi"))["why"] == "held"
    assert room.chat.held_until(fresh) <= time.time() + chat_mod.IP_HOLD_HOURS * 3600
    # ...but not the people who posted from it before.
    assert await say(room, neighbour, t="chat-say", txt="still here") is None
    # The mute outlives a restart (the address hold doesn't).
    again = Chat(room.chat.store)
    await again.load()
    assert again.muted_until(spammer) is not None and again.held_until(fresh) is None

    await say(room, mod, t="chat-mod", op="unmute", id=second["id"])
    assert (await say(room, spammer, t="chat-say", txt="sorry")) is None
    sorry = posted(room)[-1]
    # A ban hides everything they said lately and mutes them for good.
    await say(room, mod, t="chat-mod", op="ban", id=sorry["id"])
    assert set(room.sent[-1]["ids"]) == {second["id"], sorry["id"]}
    room.clock.t += 10
    assert (await say(room, spammer, t="chat-say", txt="again"))["until"] == 0

    # A moderator's own message carries the badge and can't be reported away.
    await say(room, mod, t="chat-say", txt="be nice")
    note = posted(room)[-1]
    assert note["mod"] is True
    r, _ = await person(room, 40, ip="8.8.8.8")
    assert await say(room, r, t="chat-report", id=note["id"]) is None


async def test_a_wrong_moderator_key_closes_the_socket(room):
    c, _ = await person(room, 1)
    with pytest.raises(Abuse):
        await say(room, c, t="chat-mod", op="auth", key="guess")
    # Without a key set, nobody is a moderator, and asking isn't an offence.
    room.chat._key = None
    c2, _ = await person(room, 2)
    assert await say(room, c2, t="chat-mod", op="auth", key=KEY) is None and not c2.mod


async def test_history_is_the_last_messages_and_old_ones_are_purged(room):
    for i in range(HISTORY + 5):
        c, _ = await person(room, 1000 + i, ip=f"9.9.{i // 200}.{i % 200}")
        assert await say(room, c, t="chat-say", txt=f"n{i}") is None
        room.clock.t += 1    # the room's own pace
    again = Chat(room.chat.store)
    await again.load()
    assert [m.body for m in again.recent] == [f"n{i}" for i in range(5, HISTORY + 5)]
    assert await room.chat.store.purge(time.time() + 1) == HISTORY + 5
    again = Chat(room.chat.store)
    await again.load()
    assert not again.recent


async def test_without_a_chat_the_hello_is_as_before(tmp_path):
    social = Social(SqliteSocialStore(tmp_path / "s.sqlite3"))
    c = social.connect("1.1.1.1")
    assert await say(social, c, t="hello", vid=vid(1)) == {"t": "me", "liked": []}
    assert await say(social, c, t="chat-say", txt="hi") is None
    await social.store.close()
