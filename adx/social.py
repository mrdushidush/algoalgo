"""Who's here, which coins they watch, which they like, and who chipped in.

Anonymous by design. The page makes a random id once (128 bits, kept in
its localStorage) and says hello with it on the live websocket. We store
only a hash of that id, never an IP, a cookie or a name. IPs are used in
memory only, to cap how many ids one address can count with in a day, so
a script that mints ids can't pump a coin's numbers.

  - online: distinct visitors with the page open right now;
  - watching: per asset, distinct visitors focused on it right now;
  - watchers: per asset, distinct visitors who ever focused on it;
  - likes: per asset, visitors whose like is on (one each, a toggle);
  - visits: per UTC day, distinct visitors, and how many of them were
    "human": the page saw real input, or stayed visible and focused for a
    while (a crawler rarely holds a websocket for 30 s, and never clicks);
  - donations: payments to the donation address (adx.decode.events), from
    the blocks the follower reads, so a donation shows up on the page in
    the block it lands in.

Two stores: Postgres (the database the follower writes, tables in
adx/db/schema.sql) or, without one, a SQLite file in the data directory.
"""

import asyncio
import hashlib
import heapq
import json
import logging
import re
import sqlite3
import time
from collections import Counter, deque
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Callable, Protocol

log = logging.getLogger(__name__)

VISITOR_ID = re.compile(r"[0-9a-f]{32}")   # fullmatch: "$" lets a trailing \n in
# Distinct visitor ids one IP may count with in a UTC day; past it, the
# page still works, its watches and likes just don't count.
MAX_IDS_PER_IP = 25
# Messages a connection may send per window, and likes per minute. Past
# the burst, messages are dropped; a connection that has another burst's
# worth dropped in one window is closed (`Abuse`).
MSG_BURST, MSG_WINDOW = 30, 10.0
LIKES_PER_MINUTE = 30
# The page's messages are under 100 characters, a chat line (adx.chat) under
# 2,000 even with every character escaped: a longer one is closed on.
MAX_MSG_CHARS = 2048
RECENT_DONATIONS = 12
# Payments to the donation address below this are dust (or spam), not shown.
DONATION_MIN_USD = 0.05
# Most-watched and most-liked lists in /v1/social/stats.
TOP = 25
# Assets per map in every block message and snapshot. The page shows counts
# for the coins it lists, which are among the busiest.
PUBLIC_TOP = 200


def _top(items, k: int = PUBLIC_TOP) -> dict[int, int]:
    return dict(heapq.nlargest(k, items, key=lambda kv: kv[1]))


def visitor_hash(vid: str) -> bytes:
    """What we keep of a visitor id: 16 bytes of its SHA-256. The ids are
    random 128-bit values, so the hash can't be walked back, and holding it
    doesn't let anyone act as that visitor."""
    return hashlib.sha256(vid.encode()).digest()[:16]


def utc_today() -> date:
    return datetime.now(UTC).date()


@dataclass
class Donation:
    offset: int          # the chain's txn counter at the payment
    round: int
    ts: int
    sender: str
    asset: int
    amount: float        # whole units
    usd: float | None

    def public(self) -> dict:
        return {"id": self.offset, "r": self.round, "ts": self.ts, "sender": self.sender,
                "asset": self.asset, "amount": self.amount,
                "usd": round(self.usd, 2) if self.usd is not None else None}


@dataclass
class Loaded:
    watchers: Counter
    likes: Counter
    donations: list[Donation]       # newest first, at most RECENT_DONATIONS
    raised_algo: float              # ALGO given (asset 0 only)
    raised_usd: float               # every donation at its value when it landed
    supporters: int                 # distinct senders
    count: int


class SocialStore(Protocol):
    async def load(self) -> Loaded: ...
    async def add_watch(self, asset: int, vh: bytes) -> bool: ...
    async def set_like(self, asset: int, vh: bytes, on: bool) -> bool: ...
    async def liked_by(self, vh: bytes) -> list[int]: ...
    async def visit(self, day: date, vh: bytes, human: bool) -> None: ...
    async def days(self, n: int) -> list[tuple[date, int, int]]: ...
    async def add_donations(self, rows: list[Donation]) -> list[Donation]: ...
    async def close(self) -> None: ...


def _ts(ts: float) -> datetime:
    return datetime.fromtimestamp(ts, UTC)


class PgSocialStore:
    """The social tables in the follower's Postgres (adx/db/schema.sql)."""

    def __init__(self, pool, read: Callable | None = None):
        self._pool = pool
        self._read = read    # adx.db.store.Store.read: the public API's reads

    async def load(self) -> Loaded:
        async with self._pool.acquire() as c:
            w = await c.fetch("SELECT asset, count(*) AS n FROM social_watch GROUP BY asset")
            lk = await c.fetch("SELECT asset, count(*) AS n FROM social_like GROUP BY asset")
            agg = await c.fetchrow(
                """SELECT count(*) AS n, count(DISTINCT sender) AS supporters,
                          coalesce(sum(usd), 0) AS usd,
                          coalesce(sum(amount) FILTER (WHERE asset = 0), 0) AS algo
                   FROM donations""")
            recent = await c.fetch(
                """SELECT txn_offset, round, ts, sender, asset, amount_units, usd
                   FROM donations ORDER BY txn_offset DESC LIMIT $1""", RECENT_DONATIONS)
        return Loaded(
            Counter({r["asset"]: r["n"] for r in w}),
            Counter({r["asset"]: r["n"] for r in lk}),
            [Donation(r["txn_offset"], r["round"], int(r["ts"].timestamp()), r["sender"],
                      r["asset"], r["amount_units"], r["usd"]) for r in recent],
            float(agg["algo"]) / 1e6, float(agg["usd"]), agg["supporters"], agg["n"],
        )

    async def add_watch(self, asset: int, vh: bytes) -> bool:
        async with self._pool.acquire() as c:
            r = await c.execute(
                "INSERT INTO social_watch (asset, visitor) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                asset, vh)
        return r.endswith(" 1")

    async def set_like(self, asset: int, vh: bytes, on: bool) -> bool:
        async with self._pool.acquire() as c:
            if on:
                r = await c.execute(
                    "INSERT INTO social_like (asset, visitor) VALUES ($1, $2) ON CONFLICT DO NOTHING",
                    asset, vh)
            else:
                r = await c.execute(
                    "DELETE FROM social_like WHERE asset = $1 AND visitor = $2", asset, vh)
        return r.endswith(" 1")

    async def liked_by(self, vh: bytes) -> list[int]:
        async with self._pool.acquire() as c:
            rows = await c.fetch("SELECT asset FROM social_like WHERE visitor = $1", vh)
        return [r["asset"] for r in rows]

    async def visit(self, day: date, vh: bytes, human: bool) -> None:
        async with self._pool.acquire() as c:
            await c.execute(
                """INSERT INTO social_visit (day, visitor, human) VALUES ($1, $2, $3)
                   ON CONFLICT (day, visitor) DO UPDATE
                   SET human = social_visit.human OR EXCLUDED.human, last_ts = now()""",
                day, vh, human)

    async def days(self, n: int) -> list[tuple[date, int, int]]:
        q = """SELECT day, count(*) AS v, count(*) FILTER (WHERE human) AS h
               FROM social_visit WHERE day > $1
               GROUP BY day ORDER BY day DESC"""
        since = utc_today() - timedelta(days=n)
        if self._read is not None:
            rows = await self._read(q, since)
        else:
            async with self._pool.acquire() as c:
                rows = await c.fetch(q, since)
        return [(r["day"], r["v"], r["h"]) for r in rows]

    async def add_donations(self, rows: list[Donation]) -> list[Donation]:
        if not rows:
            return []
        new = []
        async with self._pool.acquire() as c:
            async with c.transaction():
                for d in rows:
                    r = await c.execute(
                        """INSERT INTO donations (txn_offset, round, ts, sender, asset, amount,
                                                  amount_units, usd)
                           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING""",
                        d.offset, d.round, _ts(d.ts), d.sender, d.asset,
                        Decimal(round(d.amount * 1e6)) if d.asset == 0 else None,
                        d.amount, d.usd)
                    if r.endswith(" 1"):
                        new.append(d)
        return new

    async def close(self) -> None:
        pass  # the pool belongs to the Store


class SqliteSocialStore:
    """The same tables in a SQLite file, for running without a database."""

    SCHEMA = """
    CREATE TABLE IF NOT EXISTS social_watch (asset INTEGER, visitor BLOB, ts REAL,
        PRIMARY KEY (asset, visitor));
    CREATE TABLE IF NOT EXISTS social_like (asset INTEGER, visitor BLOB, ts REAL,
        PRIMARY KEY (asset, visitor));
    CREATE TABLE IF NOT EXISTS social_visit (day TEXT, visitor BLOB, human INTEGER,
        first_ts REAL, last_ts REAL, PRIMARY KEY (day, visitor));
    CREATE TABLE IF NOT EXISTS donations (txn_offset INTEGER PRIMARY KEY, round INTEGER,
        ts INTEGER, sender TEXT, asset INTEGER, amount_units REAL, usd REAL);
    """

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self._db.executescript(self.SCHEMA)
        self._lock = asyncio.Lock()

    async def _run(self, fn):
        async with self._lock:
            return await asyncio.to_thread(fn, self._db)

    async def load(self) -> Loaded:
        def q(db):
            w = db.execute("SELECT asset, count(*) FROM social_watch GROUP BY asset").fetchall()
            lk = db.execute("SELECT asset, count(*) FROM social_like GROUP BY asset").fetchall()
            n, sup, usd, algo = db.execute(
                """SELECT count(*), count(DISTINCT sender), coalesce(sum(usd), 0),
                          coalesce(sum(CASE WHEN asset = 0 THEN amount_units END), 0)
                   FROM donations""").fetchone()
            recent = db.execute(
                """SELECT txn_offset, round, ts, sender, asset, amount_units, usd
                   FROM donations ORDER BY txn_offset DESC LIMIT ?""",
                (RECENT_DONATIONS,)).fetchall()
            return Loaded(Counter(dict(w)), Counter(dict(lk)),
                          [Donation(*r) for r in recent], float(algo), float(usd), sup, n)
        return await self._run(q)

    async def add_watch(self, asset: int, vh: bytes) -> bool:
        return await self._run(lambda db: db.execute(
            "INSERT OR IGNORE INTO social_watch VALUES (?, ?, ?)",
            (asset, vh, time.time())).rowcount == 1)

    async def set_like(self, asset: int, vh: bytes, on: bool) -> bool:
        if on:
            sql, args = "INSERT OR IGNORE INTO social_like VALUES (?, ?, ?)", (asset, vh, time.time())
        else:
            sql, args = "DELETE FROM social_like WHERE asset = ? AND visitor = ?", (asset, vh)
        return await self._run(lambda db: db.execute(sql, args).rowcount == 1)

    async def liked_by(self, vh: bytes) -> list[int]:
        return await self._run(lambda db: [r[0] for r in db.execute(
            "SELECT asset FROM social_like WHERE visitor = ?", (vh,))])

    async def visit(self, day: date, vh: bytes, human: bool) -> None:
        now = time.time()
        await self._run(lambda db: db.execute(
            """INSERT INTO social_visit VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (day, visitor) DO UPDATE
               SET human = max(human, excluded.human), last_ts = excluded.last_ts""",
            (day.isoformat(), vh, int(human), now, now)))

    async def days(self, n: int) -> list[tuple[date, int, int]]:
        rows = await self._run(lambda db: db.execute(
            """SELECT day, count(*), sum(human) FROM social_visit WHERE day > ?
               GROUP BY day ORDER BY day DESC""",
            ((utc_today() - timedelta(days=n)).isoformat(),)).fetchall())
        return [(date.fromisoformat(d), v, h or 0) for d, v, h in rows]

    async def add_donations(self, rows: list[Donation]) -> list[Donation]:
        def q(db):
            new = []
            for d in rows:
                cur = db.execute(
                    "INSERT OR IGNORE INTO donations VALUES (?, ?, ?, ?, ?, ?, ?)",
                    (d.offset, d.round, d.ts, d.sender, d.asset, d.amount, d.usd))
                if cur.rowcount == 1:
                    new.append(d)
            return new
        return await self._run(q) if rows else []

    async def close(self) -> None:
        self._db.close()


@dataclass(eq=False)
class Conn:
    ip: str
    vh: bytes | None = None
    counted: bool = False          # within its IP's daily id cap
    mod: bool = False              # sent the chat's moderator key (adx.chat)
    focus: int | None = None
    human: bool = False
    msgs: deque = field(default_factory=deque)
    dropped: deque = field(default_factory=deque)
    likes: deque = field(default_factory=deque)


class Abuse(Exception):
    """A connection broke the message limits: the API closes it (1008)."""


class Social:
    """The live counts, kept in memory and written through to a store."""

    def __init__(self, store: SocialStore, donation_address: str = "",
                 known_asset: Callable[[int], bool] = lambda a: True,
                 publish: Callable[[dict], None] = lambda m: None):
        self.store = store
        self.donation_address = donation_address
        self.known_asset = known_asset
        self.publish = publish
        self.chat = None    # adx.chat.Chat, set by the API: its messages ride this socket
        self.conns: set[Conn] = set()
        self.watchers: Counter = Counter()
        self.likes: Counter = Counter()
        self.donations: deque[Donation] = deque(maxlen=RECENT_DONATIONS)
        self.raised_algo = 0.0
        self.raised_usd = 0.0
        self.supporters: set[str] = set()     # this run's new senders, on top of the loaded count
        self._supporters_loaded = 0
        self.donation_count = 0
        self._ip_day = utc_today()
        self._ip_ids: dict[str, set[bytes]] = {}
        self._push_pending = False

    async def load(self) -> None:
        got = await self.store.load()
        self.watchers, self.likes = got.watchers, got.likes
        self.donations.extend(reversed(got.donations))
        self.raised_algo, self.raised_usd = got.raised_algo, got.raised_usd
        self._supporters_loaded, self.donation_count = got.supporters, got.count

    # -- what the page sees ------------------------------------------------

    def online(self) -> int:
        """People here: visitor ids within their IP's daily cap."""
        return len({c.vh for c in self.conns if c.counted})

    def watching(self) -> dict[int, int]:
        per: dict[int, set[bytes]] = {}
        for c in self.conns:
            if c.counted and c.focus is not None:
                per.setdefault(c.focus, set()).add(c.vh)
        return {a: len(v) for a, v in per.items()}

    def public(self) -> dict:
        """What every block message and snapshot carries: each map cut to
        its PUBLIC_TOP assets, so watching many assets can't grow them."""
        return {
            "online": self.online(),
            "watching": _top(self.watching().items()),
            "watchers": _top(self.watchers.items()),
            "likes": _top((a, n) for a, n in self.likes.items() if n > 0),
        }

    def donate_public(self) -> dict | None:
        if not self.donation_address:
            return None
        return {
            "address": self.donation_address,
            "raisedAlgo": round(self.raised_algo, 6),
            "raisedUsd": round(self.raised_usd, 2),
            "supporters": self._supporters_loaded + len(self.supporters),
            "count": self.donation_count,
            "recent": [d.public() for d in reversed(self.donations)],
        }

    def _push_soon(self) -> None:
        """A change everyone should see (a like): sent within a second,
        coalesced, rather than waiting for the next block."""
        if self._push_pending:
            return
        self._push_pending = True

        async def later():
            await asyncio.sleep(0.5)
            self._push_pending = False
            self.publish({"t": "social", **self.public()})
        try:
            asyncio.get_running_loop().create_task(later())
        except RuntimeError:
            self._push_pending = False

    # -- connections -------------------------------------------------------

    def connect(self, ip: str) -> Conn:
        c = Conn(ip)
        self.conns.add(c)
        return c

    def disconnect(self, c: Conn) -> None:
        self.conns.discard(c)

    def _admit(self, ip: str, vh: bytes) -> bool:
        today = utc_today()
        if today != self._ip_day:
            self._ip_day, self._ip_ids = today, {}
        ids = self._ip_ids.setdefault(ip, set())
        if vh in ids:
            return True
        if len(ids) >= MAX_IDS_PER_IP:
            return False
        ids.add(vh)
        return True

    @staticmethod
    def _allow(q: deque, limit: int, window: float) -> bool:
        now = time.monotonic()
        while q and now - q[0] > window:
            q.popleft()
        if len(q) >= limit:
            return False
        q.append(now)
        return True

    async def handle(self, c: Conn, text: str) -> dict | None:
        """One message from a page; the reply to send back, if any. Raises
        Abuse for a message too long, or too many dropped for the rate."""
        if len(text) > MAX_MSG_CHARS:
            raise Abuse(f"a message of {len(text)} characters")
        if not self._allow(c.msgs, MSG_BURST, MSG_WINDOW):
            if not self._allow(c.dropped, MSG_BURST, MSG_WINDOW):
                raise Abuse(f"over {2 * MSG_BURST} messages in {MSG_WINDOW:g} s")
            return None
        try:
            msg = json.loads(text)
        except ValueError:
            return None
        if not isinstance(msg, dict):
            return None
        kind = msg.get("t")
        if kind == "hello":
            vid = msg.get("vid")
            if c.vh is not None or not isinstance(vid, str) or not VISITOR_ID.fullmatch(vid):
                return None
            c.vh = visitor_hash(vid)
            c.counted = self._admit(c.ip, c.vh)
            if c.counted:
                await self.store.visit(utc_today(), c.vh, False)
            me = {"t": "me", "liked": await self.store.liked_by(c.vh)}
            if self.chat is not None:
                me["chat"] = self.chat.me(c)
            return me
        if c.vh is None:
            return None
        if kind == "human":
            if not c.human:
                c.human = True
                if c.counted:
                    await self.store.visit(utc_today(), c.vh, True)
            return None
        if isinstance(kind, str) and kind.startswith("chat-"):
            return await self.chat.handle(c, kind, msg) if self.chat is not None else None
        asset = msg.get("asset")
        if asset is not None and (not isinstance(asset, int) or isinstance(asset, bool)
                                  or not 0 < asset < 2**63 or not self.known_asset(asset)):
            return None
        if kind == "watch":
            # Shown with the next block (~3 s): a watch isn't worth a push to everyone.
            c.focus = asset
            if asset is not None and c.counted and await self.store.add_watch(asset, c.vh):
                self.watchers[asset] += 1
            return None
        if kind == "like" and asset is not None:
            on = msg.get("on") is True
            if not self._allow(c.likes, LIKES_PER_MINUTE, 60.0):
                return None
            if c.counted and await self.store.set_like(asset, c.vh, on):
                self.likes[asset] += 1 if on else -1
                self._push_soon()
            return {"t": "liked", "asset": asset, "on": on, "n": max(0, self.likes[asset])}
        return None

    # -- donations ---------------------------------------------------------

    async def record_donations(self, rows: list[Donation]) -> list[Donation]:
        """Payments to the donation address from a block (idempotent: a
        round read twice counts once). Returns the new ones."""
        rows = [d for d in rows if d.usd is None or d.usd >= DONATION_MIN_USD]
        new = await self.store.add_donations(rows)
        for d in new:
            self.donations.append(d)
            self.donation_count += 1
            if d.asset == 0:
                self.raised_algo += d.amount
            self.raised_usd += d.usd or 0.0
            self.supporters.add(d.sender)
        if new:
            self.publish({"t": "donate", "donate": self.donate_public()})
        return new

    async def stats(self, days: int = 30) -> dict:
        return {
            "online": self.online(),
            "connections": len(self.conns),
            "days": [{"day": d.isoformat(), "visitors": v, "humans": h}
                     for d, v, h in await self.store.days(days)],
            "mostWatched": self.watchers.most_common(TOP),
            "mostLiked": [(a, n) for a, n in self.likes.most_common(TOP) if n > 0],
            "donations": self.donate_public(),
        }
