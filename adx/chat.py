"""The live chat: one room for the whole site, on the live websocket.

Anonymous like the rest of adx.social. A poster is the hash of the random id
their page made (social.visitor_hash), and their name in the room is a
handle made from that hash ("calm-otter-3f2a") with a key only the server
has: the same in every tab of that browser, and nowhere else. Without the
key, anyone could try ids at home until one gave somebody else's name. No IP
is stored. An IP is kept in memory only, beside the last messages, so that a
mute also holds, for a day at most, new posters from the address a muted
poster wrote from (a new id is one click away). People who posted from it
before keep posting: an address is often shared (a carrier's NAT, an office,
a VPN). A second poster muted there while it is held closes it to them too:
that is one person with ids made in advance.

What a message may be:
  - one line of at most MAX_CHARS characters, cleaned as chain text is (no
    control, bidi or zero-width characters; stacked marks cut to two);
  - without links: a URL, a domain name or an IP address refuses the whole
    message, so the room can't carry phishing or fake "support". $TICKER is
    read here into one asset id, so every page links the same coin for it
    (and a look-alike token made later can't take the link over). One read
    as an unlisted asset is marked: the page shows Hyperliquid's market of
    that ticker instead if it has one ($BTC is Bitcoin, not "BTC Coin"), as
    it does for a $TICKER no asset has ($XRP, $NVDA). The page shows
    Algorand addresses by name, as the tape does;
  - without a word from the blocked list. The list is kept as salted hashes
    so this repo doesn't print it: `python -m adx.chat hash WORD` makes an
    entry;
  - from a visitor counted within its IP's daily cap whose page saw real
    input, one message per POST_GAP seconds at most (a few per IP, whatever
    its ids), and not a repeat of one of its last few.

A line that starts with "/" or holds the moderator key is never posted.

Reports: from REPORTS_TO_HIDE distinct addresses, they hide a message for
everyone (one person can make any number of visitor ids).
Moderators: a socket that sends ADX_CHAT_ADMIN_KEY may hide a message, mute
its author (for some hours, or for good), lift a mute, or hide everything
its author said lately. Messages are kept KEEP_DAYS days, then deleted with
their reports.

Two stores, as adx.social: the follower's Postgres, or a SQLite file.
"""

import asyncio
import hashlib
import hmac
import json
import logging
import math
import re
import secrets
import sqlite3
import sys
import time
import unicodedata
from collections import deque
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Callable, Iterable, Protocol

from adx.social import Abuse, Conn

log = logging.getLogger(__name__)

MAX_CHARS = 280
POST_GAP = 3.0                       # seconds between one visitor's messages
IP_BURST, IP_WINDOW = 5, 15.0        # messages from one IP, all its ids together
ROOM_BURST, ROOM_WINDOW = 40, 10.0   # the whole room: past it, "busy"
REPEAT_KEEP, REPEAT_SPAN = 3, 120.0  # a visitor's last texts that can't be sent again
REPORTS_TO_HIDE = 3
REPORTS_PER_MINUTE = 10
HISTORY = 100                        # messages a page gets when it says hello
KEEP_DAYS = 30
MENTIONS = 6                         # $TICKERs read in one message
MAX_MUTE_HOURS = 24 * 365
IP_HOLD_HOURS = 24                   # a muted poster's address, for its new posters
KNOWN = 1000                         # recent messages kept in memory, with their IP
FOREVER = math.inf

# --- handles -----------------------------------------------------------------

ADJECTIVES = (
    "calm brave quick lucky sunny witty bold chill clever cosmic eager fuzzy gentle happy "
    "jolly keen lively mellow nimble proud quiet rapid shiny snappy steady swift tidy vivid "
    "wise zesty breezy humble").split()
ANIMALS = (
    "otter fox panda koala heron lynx owl falcon badger beaver bison crane dolphin eagle "
    "ferret gecko hare ibis jaguar kiwi lemur marten narwhal ocelot puffin quokka raven "
    "seal tapir walrus yak zebra").split()


def handle(vh: bytes, key: bytes) -> str:
    """A visitor's name in the room. Made from its stored hash with the
    server's key, so the name says nothing about the stored value, and only
    the server can tell which id gives which name."""
    d = hmac.new(key, b"adx-chat-handle:" + vh, hashlib.sha256).digest()
    return f"{ADJECTIVES[d[0] % len(ADJECTIVES)]}-{ANIMALS[d[1] % len(ANIMALS)]}-{d[2:4].hex()}"


# --- text --------------------------------------------------------------------

def clean_body(s: str) -> str:
    """One line fit to show: no control, format (bidi overrides, zero-width
    joiners and spaces), private-use or unassigned characters, at most two
    combining marks on a letter, whitespace collapsed."""
    out = []
    marks = 0
    for ch in unicodedata.normalize("NFC", s):
        if ch.isspace():
            out.append(" ")
            marks = 0
            continue
        cat = unicodedata.category(ch)
        if cat[0] == "C":
            continue
        if cat == "Mn":
            marks += 1
            if marks > 2:
                continue
        else:
            marks = 0
        out.append(ch)
    return " ".join("".join(out).split())


# Generic top-level domains a scam might use. Any two-letter one counts too
# (country codes: t.me, bit.ly, discord.gg, pera.io). Not ".algo": an NFD
# name is an Algorand name, not a site.
GTLDS = frozenset("""
com net org info biz app dev xyz top site online store shop club live news blog cloud page
tech space website fun vip win bet cash money network exchange market markets trade trading
capital fund pro world today agency digital host icu rest bond cfd sbs click buzz monster guru
life work works zone run social chat email global art wiki ltd group xxx porn sex adult finance
link gold claims crypto nft wallet dao bitcoin blockchain eth coin codes tools support help
services solutions systems community foundation ventures events games game fyi cool best mobi
name asia cyou quest skin lat uno one ink red blue pink black plus inc llc gov edu mil int
academy video stream tube media photo pics download zip mov review loan loans credit bank
insure tax law legal forex bid vote party date dating love sexy cam webcam casino poker lotto
bingo gift gifts deals sale discount promo free hosting domains studio design kim men xin
""".split())

_SCHEME = re.compile(r"[a-z][a-z0-9+.\-]*://")
_WWW = re.compile(r"\bwww\.")
_IP = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
_DOMAIN = re.compile(r"\b(?:[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?\.)+([a-z]{2,24}|xn--[a-z0-9\-]+)\b")
# Dots spelled out to slip past a filter: pera[.]app, pera(dot)app, pera dot app.
_SPELLED_DOT = re.compile(
    r"\s*(?:\[\s*\.\s*\]|\(\s*\.\s*\)|\{\s*\.\s*\}|\[\s*dot\s*\]|\(\s*dot\s*\)|\{\s*dot\s*\})\s*"
    r"|\s+dot\s+|[。．｡]")


def find_link(body: str) -> str | None:
    """The first piece of the text that reads as a link, or None."""
    probe = _SPELLED_DOT.sub(".", unicodedata.normalize("NFKC", body).casefold())
    for rx in (_SCHEME, _WWW, _IP):
        m = rx.search(probe)
        if m:
            return m.group(0)
    for m in _DOMAIN.finditer(probe):
        tld = m.group(1)
        if len(tld) == 2 or tld in GTLDS or tld.startswith("xn--"):
            return m.group(0)
    return None


_SALT = b"adx-chat:"
# Slurs, as _word_hash gives them (each word and its letters-run-once form).
BLOCKED = frozenset("""
040dd9389dda3a2a 0bd4d8cd9d405bb2 12d2f8bff6b0bfa6 257a8923e297c00f 2c6b033c3dfa6197
476ce115f381b720 5271b3dc5693dac2 5f9da66f267a6400 6e1c7503886529c6 722861d60104b15d
85960fc04afa82da 89548882b24f0ab0 8fb1ef2f735c78dc 9df0fd7701ae2478 a5d9aaf21d9e7609
af0084698ae0ab0d b7c65582fe0aaf1e bc47eb1deea8e860 cbebff1f315dbf1c cddf33f206d1eae8
d3ac771c995014e6 e069d97ae8e2fa87 e23647490d25278f e81fa010ef2422a3 ea6c12898e05626f
efe50af5a905ea47 f727536b98f6f132
""".split())
_LEET = str.maketrans("013457@", "oieasta")
_RUN = re.compile(r"(.)\1+")


def _word_hash(w: str) -> str:
    return hashlib.sha256(_SALT + w.encode()).hexdigest()[:16]


def _forms(w: str) -> set[str]:
    out = {w, _RUN.sub(r"\1", w)}
    for f in list(out):
        if f.endswith("es") and len(f) > 4:
            out.add(f[:-2])
        if f.endswith("s") and len(f) > 3:
            out.add(f[:-1])
    return out


def blocked_word(body: str, blocked: frozenset[str] = BLOCKED) -> bool:
    text = unicodedata.normalize("NFKC", body).casefold().translate(_LEET)
    return any(_word_hash(f) in blocked
               for w in re.findall(r"[a-z]+", text) for f in _forms(w))


# $HOG, $goBTC. A letter first, so $100 and $5k stay money.
TICKER = re.compile(r"\$([A-Za-z][A-Za-z0-9]{0,11})\b", re.ASCII)


class Tickers:
    """$TICKER → one asset id. Among the assets with that ticker, the ones on
    Tinyman's list come first, then the deepest priced, then the oldest.
    `assets` gives (id, ticker, listed) for every known asset; the index is
    rebuilt from it once a minute at most, and only when the chat asks."""

    def __init__(self, assets: Callable[[], Iterable[tuple[int, str, bool]]],
                 depth: Callable[[int], float], ttl: float = 60.0):
        self._assets = assets
        self._depth = depth
        self._ttl = ttl
        self._at = -math.inf
        self._index: dict[str, list[tuple[int, bool]]] = {}

    def resolve(self, tok: str) -> int | None:
        now = time.monotonic()
        if now - self._at > self._ttl:
            index: dict[str, list[tuple[int, bool]]] = {}
            for aid, ticker, listed in self._assets():
                if ticker:
                    index.setdefault(ticker.casefold(), []).append((aid, listed))
            self._index, self._at = index, now
        cands = self._index.get(tok.casefold())
        if not cands:
            return None
        listed = [a for a, ok in cands if ok]
        pool = listed or [a for a, _ in cands]
        if len(pool) == 1:
            return pool[0]
        return max(pool, key=lambda a: (self._depth(a), -a))


# --- messages and their store -------------------------------------------------

@dataclass(eq=False)
class Msg:
    id: int
    ts: int
    vh: bytes
    body: str
    assets: dict[str, int]
    mod: bool = False
    hidden: bool = False

    def public(self, h: str) -> dict:
        out = {"id": self.id, "ts": self.ts, "h": h, "txt": self.body}
        if self.assets:
            out["a"] = self.assets
        if self.mod:
            out["mod"] = True
        return out


class ChatStore(Protocol):
    async def handle_key(self) -> bytes: ...                   # made once, then kept
    async def recent(self, n: int) -> list[Msg]: ...           # visible ones, oldest first
    async def add(self, vh: bytes, body: str, assets: dict[str, int], mod: bool) -> Msg: ...
    async def report(self, msg: int, vh: bytes) -> int: ...     # its reporters, this one counted
    async def hide(self, ids: list[int]) -> None: ...
    async def mutes(self) -> dict[bytes, float]: ...            # visitor -> until (FOREVER)
    async def mute(self, vh: bytes, until: float) -> None: ...
    async def unmute(self, vh: bytes) -> None: ...
    async def purge(self, before: float) -> int: ...            # messages deleted
    async def close(self) -> None: ...


def _assets_json(assets: dict[str, int]) -> str | None:
    return json.dumps(assets, separators=(",", ":")) if assets else None


def _assets_of(s: str | None) -> dict[str, int]:
    return json.loads(s) if s else {}


class PgChatStore:
    """The chat tables in the follower's Postgres (adx/db/schema.sql)."""

    def __init__(self, pool):
        self._pool = pool

    async def handle_key(self) -> bytes:
        async with self._pool.acquire() as c:
            await c.execute("INSERT INTO chat_key (key) VALUES ($1) ON CONFLICT DO NOTHING",
                            secrets.token_bytes(32))
            return bytes(await c.fetchval("SELECT key FROM chat_key"))

    async def recent(self, n: int) -> list[Msg]:
        async with self._pool.acquire() as c:
            rows = await c.fetch(
                """SELECT id, ts, visitor, body, assets, moderator FROM chat_msg
                   WHERE NOT hidden ORDER BY id DESC LIMIT $1""", n)
        return [Msg(r["id"], int(r["ts"].timestamp()), bytes(r["visitor"]), r["body"],
                    _assets_of(r["assets"]), r["moderator"]) for r in reversed(rows)]

    async def add(self, vh, body, assets, mod) -> Msg:
        async with self._pool.acquire() as c:
            r = await c.fetchrow(
                """INSERT INTO chat_msg (visitor, body, assets, moderator)
                   VALUES ($1, $2, $3, $4) RETURNING id, ts""",
                vh, body, _assets_json(assets), mod)
        return Msg(r["id"], int(r["ts"].timestamp()), vh, body, assets, mod)

    async def report(self, msg, vh) -> int:
        async with self._pool.acquire() as c:
            async with c.transaction():
                await c.execute(
                    """INSERT INTO chat_report (msg, visitor)
                       SELECT id, $2 FROM chat_msg WHERE id = $1 ON CONFLICT DO NOTHING""",
                    msg, vh)
                return await c.fetchval("SELECT count(*) FROM chat_report WHERE msg = $1", msg)

    async def hide(self, ids) -> None:
        async with self._pool.acquire() as c:
            await c.execute("UPDATE chat_msg SET hidden = true WHERE id = ANY($1::bigint[])", ids)

    async def mutes(self) -> dict[bytes, float]:
        async with self._pool.acquire() as c:
            rows = await c.fetch(
                "SELECT visitor, until FROM chat_mute WHERE until IS NULL OR until > now()")
        return {bytes(r["visitor"]): FOREVER if r["until"] is None else r["until"].timestamp()
                for r in rows}

    async def mute(self, vh, until) -> None:
        when = None if until == FOREVER else datetime.fromtimestamp(until, UTC)
        async with self._pool.acquire() as c:
            await c.execute(
                """INSERT INTO chat_mute (visitor, until) VALUES ($1, $2)
                   ON CONFLICT (visitor) DO UPDATE SET until = EXCLUDED.until""", vh, when)

    async def unmute(self, vh) -> None:
        async with self._pool.acquire() as c:
            await c.execute("DELETE FROM chat_mute WHERE visitor = $1", vh)

    async def purge(self, before) -> int:
        async with self._pool.acquire() as c:
            r = await c.execute("DELETE FROM chat_msg WHERE ts < $1",
                                datetime.fromtimestamp(before, UTC))
            await c.execute("DELETE FROM chat_mute WHERE until < now()")
        return int(r.split()[-1])

    async def close(self) -> None:
        pass  # the pool belongs to the Store


class SqliteChatStore:
    """The same tables in a SQLite file, for running without a database."""

    SCHEMA = """
    CREATE TABLE IF NOT EXISTS chat_msg (id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL,
        visitor BLOB, body TEXT, assets TEXT, moderator INTEGER, hidden INTEGER DEFAULT 0);
    CREATE INDEX IF NOT EXISTS chat_msg_ts ON chat_msg (ts);
    CREATE TABLE IF NOT EXISTS chat_report (msg INTEGER, visitor BLOB, PRIMARY KEY (msg, visitor));
    CREATE TABLE IF NOT EXISTS chat_mute (visitor BLOB PRIMARY KEY, until REAL);
    CREATE TABLE IF NOT EXISTS chat_key (one INTEGER PRIMARY KEY CHECK (one = 1), key BLOB);
    """

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.executescript(self.SCHEMA)
        self._lock = asyncio.Lock()

    async def _run(self, fn):
        async with self._lock:
            return await asyncio.to_thread(fn, self._db)

    async def handle_key(self) -> bytes:
        def q(db):
            db.execute("INSERT OR IGNORE INTO chat_key VALUES (1, ?)", (secrets.token_bytes(32),))
            return bytes(db.execute("SELECT key FROM chat_key").fetchone()[0])
        return await self._run(q)

    async def recent(self, n: int) -> list[Msg]:
        rows = await self._run(lambda db: db.execute(
            """SELECT id, ts, visitor, body, assets, moderator FROM chat_msg
               WHERE hidden = 0 ORDER BY id DESC LIMIT ?""", (n,)).fetchall())
        return [Msg(i, int(ts), bytes(v), b, _assets_of(a), bool(m))
                for i, ts, v, b, a, m in reversed(rows)]

    async def add(self, vh, body, assets, mod) -> Msg:
        now = time.time()
        cur = await self._run(lambda db: db.execute(
            "INSERT INTO chat_msg (ts, visitor, body, assets, moderator) VALUES (?, ?, ?, ?, ?)",
            (now, vh, body, _assets_json(assets), int(mod))))
        return Msg(cur.lastrowid, int(now), vh, body, assets, mod)

    async def report(self, msg, vh) -> int:
        def q(db):
            db.execute("""INSERT OR IGNORE INTO chat_report (msg, visitor)
                          SELECT id, ? FROM chat_msg WHERE id = ?""", (vh, msg))
            return db.execute("SELECT count(*) FROM chat_report WHERE msg = ?", (msg,)).fetchone()[0]
        return await self._run(q)

    async def hide(self, ids) -> None:
        await self._run(lambda db: db.executemany(
            "UPDATE chat_msg SET hidden = 1 WHERE id = ?", [(i,) for i in ids]))

    async def mutes(self) -> dict[bytes, float]:
        rows = await self._run(lambda db: db.execute(
            "SELECT visitor, until FROM chat_mute WHERE until IS NULL OR until > ?",
            (time.time(),)).fetchall())
        return {bytes(v): FOREVER if u is None else u for v, u in rows}

    async def mute(self, vh, until) -> None:
        await self._run(lambda db: db.execute(
            "INSERT OR REPLACE INTO chat_mute VALUES (?, ?)",
            (vh, None if until == FOREVER else until)))

    async def unmute(self, vh) -> None:
        await self._run(lambda db: db.execute("DELETE FROM chat_mute WHERE visitor = ?", (vh,)))

    async def purge(self, before) -> int:
        def q(db):
            db.execute("DELETE FROM chat_report WHERE msg IN (SELECT id FROM chat_msg WHERE ts < ?)",
                       (before,))
            n = db.execute("DELETE FROM chat_msg WHERE ts < ?", (before,)).rowcount
            db.execute("DELETE FROM chat_mute WHERE until < ?", (time.time(),))
            return n
        return await self._run(q)

    async def close(self) -> None:
        self._db.close()


# --- the room ------------------------------------------------------------------

def _allow(q: deque, limit: int, window: float, now: float) -> bool:
    while q and now - q[0] > window:
        q.popleft()
    if len(q) >= limit:
        return False
    q.append(now)
    return True


def _err(why: str, text: str, **more) -> dict:
    return {"t": "chat-err", "why": why, "msg": text, **more}


def _msg_id(v) -> int | None:
    return v if isinstance(v, int) and not isinstance(v, bool) and 0 < v < 2**63 else None


class Chat:
    def __init__(self, store: ChatStore, publish: Callable[[dict], None] = lambda m: None,
                 resolve: Callable[[str], int | None] = lambda t: None, admin_key: str = "",
                 vouched: Callable[[int], bool] = lambda a: True):
        self.store = store
        self.publish = publish
        self.resolve = resolve
        self.vouched = vouched
        self._key = hashlib.sha256(admin_key.encode()).digest() if admin_key else None
        self.recent: deque[Msg] = deque(maxlen=HISTORY)
        self._known: dict[int, Msg] = {}     # the last KNOWN messages, by id
        self._ips: dict[int, str] = {}       # their IPs (memory only)
        self._mutes: dict[bytes, float] = {}
        # An address a muted poster wrote from: (until, since, who). It holds
        # only visitors who hadn't posted before `since` (a fresh id made to
        # get around the mute), not the people who share the address (a
        # carrier's NAT, an office, a VPN); everyone there once a second
        # poster is muted from it while it is held (`since` -inf).
        self._ip_holds: dict[str, tuple[float, float, bytes]] = {}
        self._handle_key = b""                # from the store (load)
        self._report_nets: dict[int, set[str]] = {}   # a message's reporters' addresses
        self._first: dict[bytes, float] = {}  # a visitor's first post we know of (unix s)
        self._last: dict[bytes, float] = {}
        self._said: dict[bytes, deque] = {}
        self._ip_posts: dict[str, deque] = {}
        self._reports: dict[bytes, deque] = {}
        self._room: deque = deque()
        self.posted = 0
        self.refused = 0

    async def load(self) -> None:
        for m in await self.store.recent(HISTORY):
            self._remember(m, None)
        self._mutes = await self.store.mutes()
        self._handle_key = await self.store.handle_key()

    def name(self, vh: bytes) -> str:
        return handle(vh, self._handle_key)

    async def run(self) -> None:
        """Deletes what's past KEEP_DAYS, hourly."""
        while True:
            try:
                n = await self.store.purge(time.time() - KEEP_DAYS * 86400)
                if n:
                    log.info("chat: %d messages older than %d days deleted", n, KEEP_DAYS)
            except Exception:
                log.exception("chat purge failed")
            now = time.time()
            self._mutes = {v: u for v, u in self._mutes.items() if u > now}
            self._ip_holds = {ip: h for ip, h in self._ip_holds.items() if h[0] > now}
            self._first = {v: t for v, t in self._first.items() if now - t < KEEP_DAYS * 86400}
            await asyncio.sleep(3600)

    def _remember(self, m: Msg, ip: str | None) -> None:
        self.recent.append(m)
        self._known[m.id] = m
        self._first.setdefault(m.vh, m.ts)
        if ip is not None:
            self._ips[m.id] = ip
        while len(self._known) > KNOWN:
            old = next(iter(self._known))
            del self._known[old]
            self._ips.pop(old, None)
            self._report_nets.pop(old, None)

    def muted_until(self, c: Conn) -> float | None:
        """Until when this visitor is muted (FOREVER), or None."""
        until = self._mutes.get(c.vh, 0.0)
        return until if until > time.time() else None

    def held_until(self, c: Conn) -> float | None:
        """Until when posting from this visitor's address is held for it, or None."""
        hold = self._ip_holds.get(c.ip)
        if hold is None or hold[0] <= time.time():
            return None
        first = self._first.get(c.vh)
        return hold[0] if first is None or first >= hold[1] else None

    def me(self, c: Conn) -> dict:
        """What a page gets with its hello: who it is here, and the room."""
        until = self.muted_until(c) or self.held_until(c)
        return {"you": self.name(c.vh), "can": c.counted, "mod": c.mod,
                "muted": None if until is None else (0 if until == FOREVER else int(until)),
                "msgs": [self.public(m) for m in self.recent]}

    def public(self, m: Msg) -> dict:
        """A message as pages get it. "u" lists the $TICKERs read as an asset
        no public list vouches for, which anyone can name BTC or MSFT: a page
        that knows a market outside Algorand by that ticker shows it instead."""
        out = m.public(self.name(m.vh))
        unvouched = [t for t, a in m.assets.items() if not self.vouched(a)]
        if unvouched:
            out["u"] = unvouched
        return out

    async def handle(self, c: Conn, kind: str, msg: dict) -> dict | None:
        if kind == "chat-say":
            reply = await self._say(c, msg.get("txt"))
            if reply is not None:
                self.refused += 1
            return reply
        if kind == "chat-report":
            return await self._report(c, _msg_id(msg.get("id")))
        if kind == "chat-mod":
            return await self._mod(c, msg)
        return None

    async def _say(self, c: Conn, txt) -> dict | None:
        if not isinstance(txt, str):
            return None
        if not c.counted:
            return _err("cap", "Too many new visitors from your network today: you can read the chat, not post.")
        if not c.human and not c.mod:
            return _err("human", "Say something once the page is open for real.")
        if not c.mod:
            until = self.muted_until(c)
            if until is not None:
                return _err("muted", "A moderator muted you.", until=0 if until == FOREVER else int(until))
            until = self.held_until(c)
            if until is not None:
                return _err("held", "New posters from your network are paused for a while "
                                    "(someone there was muted).", until=int(until))
        body = clean_body(txt)
        if not body:
            return None
        if len(body) > MAX_CHARS:
            return _err("long", f"At most {MAX_CHARS} characters.")
        if body.startswith("/") or self._holds_key(body):
            return _err("cmd", "That reads as a command, so it wasn't posted.")
        link = find_link(body)
        if link is not None:
            return _err("link", f"No links in the chat (“{link}” reads as one). "
                                "Name a site without its dot.")
        if blocked_word(body):
            return _err("word", "That word isn't allowed here.")
        now = time.monotonic()
        norm = " ".join(body.casefold().split())
        said = self._said.setdefault(c.vh, deque(maxlen=REPEAT_KEEP))
        if not c.mod:
            if any(t == norm and now - at < REPEAT_SPAN for at, t in said):
                return _err("dup", "You just said that.")
            if now - self._last.get(c.vh, -math.inf) < POST_GAP:
                return _err("slow", f"One message every {POST_GAP:g} seconds.")
            if not _allow(self._ip_posts.setdefault(c.ip, deque()), IP_BURST, IP_WINDOW, now):
                return _err("slow", "Lots of messages from your network: wait a few seconds.")
            if not _allow(self._room, ROOM_BURST, ROOM_WINDOW, now):
                return _err("busy", "The room is busy: try again in a few seconds.")
        self._last[c.vh] = now
        said.append((now, norm))
        if len(self._last) > 20_000:     # forget visitors quiet for a while
            self._last = {v: t for v, t in self._last.items() if now - t < REPEAT_SPAN}
            self._said = {v: self._said[v] for v in self._last if v in self._said}
            self._ip_posts = {ip: q for ip, q in self._ip_posts.items() if q and now - q[-1] < IP_WINDOW}
        assets: dict[str, int] = {}
        for tok in TICKER.findall(body):
            if tok in assets:
                continue
            if len(assets) >= MENTIONS:
                break
            aid = self.resolve(tok)
            if aid is not None:
                assets[tok] = aid
        m = await self.store.add(c.vh, body, assets, c.mod)
        self._remember(m, c.ip)
        self.posted += 1
        self.publish({"t": "chat", "m": self.public(m)})
        return None

    def _holds_key(self, body: str) -> bool:
        """Whether a word of it is the moderator key (a mistyped "/mod KEY")."""
        return self._key is not None and any(
            hmac.compare_digest(hashlib.sha256(w.encode()).digest(), self._key)
            for w in body.split())

    async def _report(self, c: Conn, mid: int | None) -> dict | None:
        m = self._known.get(mid) if mid is not None else None
        if m is None or m.hidden or m.mod or m.vh == c.vh or not c.counted or not c.human:
            return None
        q = self._reports.setdefault(c.vh, deque())
        if not _allow(q, REPORTS_PER_MINUTE, 60.0, time.monotonic()):
            return None
        nets = self._report_nets.setdefault(m.id, set())
        nets.add(c.ip)
        n = await self.store.report(m.id, c.vh)
        if len(nets) >= REPORTS_TO_HIDE:
            log.info("chat: message %d hidden by %d reports from %d addresses", m.id, n, len(nets))
            self._report_nets.pop(m.id, None)
            await self._hide([m.id])
        return {"t": "chat-reported", "id": m.id}

    async def _hide(self, ids: list[int]) -> None:
        if not ids:
            return
        await self.store.hide(ids)
        for i in ids:
            m = self._known.get(i)
            if m is not None and not m.hidden:
                m.hidden = True
                try:
                    self.recent.remove(m)
                except ValueError:
                    pass
        self.publish({"t": "chat-hide", "ids": ids})

    async def _mod(self, c: Conn, msg: dict) -> dict | None:
        op = msg.get("op")
        if op == "auth":
            key = msg.get("key")
            if self._key is None or not isinstance(key, str):
                return None
            if not hmac.compare_digest(hashlib.sha256(key.encode()).digest(), self._key):
                raise Abuse("a wrong moderator key")
            c.mod = True
            log.info("chat: a moderator signed in")
            return {"t": "chat-you", "mod": True}
        if not c.mod:
            return None
        mid = _msg_id(msg.get("id"))
        m = self._known.get(mid) if mid is not None else None
        if m is None:
            return None
        if op == "hide":
            await self._hide([m.id])
        elif op in ("mute", "ban"):
            hours = msg.get("hours", 24) if op == "mute" else 0
            if not isinstance(hours, int) or isinstance(hours, bool) or not 0 <= hours <= MAX_MUTE_HOURS:
                return None
            until = FOREVER if hours == 0 else time.time() + hours * 3600
            await self.store.mute(m.vh, until)
            self._mutes[m.vh] = until
            ip = self._ips.get(m.id)
            if ip is not None:
                # Memory only, and a day at most: an address changes hands.
                now = time.time()
                held = self._ip_holds.get(ip)
                again = held is not None and held[0] > now and (
                    held[2] != m.vh or held[1] == -math.inf)
                self._ip_holds[ip] = (min(until, now + IP_HOLD_HOURS * 3600),
                                      -math.inf if again else now, m.vh)
            if op == "ban":
                await self._hide([x.id for x in self._known.values() if x.vh == m.vh and not x.hidden])
            log.info("chat: %s %s (message %d)", op, self.name(m.vh), m.id)
        elif op == "unmute":
            await self.store.unmute(m.vh)
            self._mutes.pop(m.vh, None)
            ip = self._ips.get(m.id)
            if ip is not None:
                self._ip_holds.pop(ip, None)
        else:
            return None
        return {"t": "chat-modded", "op": op, "id": m.id, "h": self.name(m.vh)}

    def stats(self) -> dict:
        return {"posted": self.posted, "refused": self.refused, "recent": len(self.recent),
                "muted": len(self._mutes)}


if __name__ == "__main__":
    # python -m adx.chat hash WORD...: entries for BLOCKED.
    if len(sys.argv) < 3 or sys.argv[1] != "hash":
        sys.exit("usage: python -m adx.chat hash WORD...")
    for word in sys.argv[2:]:
        w = word.casefold()
        print(" ".join(sorted({_word_hash(w), _word_hash(_RUN.sub(r"\1", w))})))
