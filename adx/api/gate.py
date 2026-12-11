"""What keeps the public API cheap: a cap on open sockets (in all and per
IP), a pace on opening them and on HTTP requests (per IP), short caches,
and the snapshot every new socket gets, serialized once a block instead of
once a visitor (it is ~0.5 MB of JSON)."""

import ipaddress
import json
import time
from typing import Callable


def ip_key(ip: str) -> str:
    """What the per-IP caps count by: an IPv4 address, or an IPv6 /64 (a
    subscriber gets a whole /64, so single v6 addresses are free to mint).
    Anything unparseable shares one key."""
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return "?"
    if a.version == 6:
        if a.ipv4_mapped is not None:
            return str(a.ipv4_mapped)
        return str(ipaddress.ip_network((a, 64), strict=False))
    return str(a)


class TokenBuckets:
    """A token bucket per key: `burst` at once, then `per_minute`."""

    # Keys kept before the full buckets (keys quiet long enough) are dropped.
    MAX_KEYS = 10_000

    def __init__(self, per_minute: float, burst: int,
                 clock: Callable[[], float] = time.monotonic):
        self._rate = per_minute / 60.0
        self._burst = float(burst)
        self._clock = clock
        self._buckets: dict[str, tuple[float, float]] = {}   # key -> (tokens, at)

    def take(self, key: str) -> bool:
        now = self._clock()
        tokens, at = self._buckets.get(key, (self._burst, now))
        tokens = min(self._burst, tokens + (now - at) * self._rate)
        ok = tokens >= 1
        self._buckets[key] = (tokens - 1 if ok else tokens, now)
        if len(self._buckets) > self.MAX_KEYS:
            self._buckets = {k: (t, a) for k, (t, a) in self._buckets.items()
                             if t + (now - a) * self._rate < self._burst}
        return ok

    def __len__(self) -> int:
        return len(self._buckets)


def body_size(value) -> int:
    """Bytes of a cached response: a Response, or (body, status)."""
    body = value[0] if isinstance(value, tuple) else getattr(value, "body", b"")
    return len(body) if isinstance(body, (bytes, bytearray, memoryview)) else 0


class TTLCache:
    """Responses kept `ttl` seconds: at most `max_items`, and at most
    `max_bytes` of bodies in all (0: no byte cap), where one body over an
    eighth of that isn't kept. A put drops the expired entries and, past a
    cap, the oldest. (Until 12-10 it was cleared only when full, so 4,096
    expired bodies of up to ~1.3 MB could sit in a 512 MB app.)"""

    def __init__(self, ttl: float, max_items: int = 1024, max_bytes: int = 0,
                 size: Callable[[object], int] = body_size,
                 clock: Callable[[], float] = time.monotonic):
        self._ttl = ttl
        self._max = max_items
        self._max_bytes = max_bytes
        self._size = size
        self._clock = clock
        # key -> (when, value, bytes); oldest first, since every entry
        # lives `ttl` and a put moves its key to the end.
        self._items: dict = {}
        self.bytes = 0

    def get(self, key):
        hit = self._items.get(key)
        if hit is None or self._clock() - hit[0] > self._ttl:
            return None
        return hit[1]

    def put(self, key, value) -> None:
        now = self._clock()
        n = self._size(value)
        old = self._items.pop(key, None)
        if old is not None:
            self.bytes -= old[2]
        if self._max_bytes and n > self._max_bytes // 8:
            return
        while self._items:
            first = next(iter(self._items))
            at, _, b = self._items[first]
            if (now - at <= self._ttl and len(self._items) < self._max
                    and (not self._max_bytes or self.bytes + n <= self._max_bytes)):
                break
            del self._items[first]
            self.bytes -= b
        self._items[key] = (now, value, n)
        self.bytes += n

    def __len__(self) -> int:
        return len(self._items)


class ClientGate:
    """Counts open sockets per IP, and paces each IP's opens with a token
    bucket. `admit` says yes and counts the socket, or no when the IP opens
    too fast or the IP or the whole feed is full; `release` undoes an admit.
    IPs are `ip_key`s."""

    def __init__(self, max_total: int, max_per_ip: int, per_minute: float = 12.0,
                 burst: int = 16, clock: Callable[[], float] = time.monotonic):
        self.max_total = max_total
        self.max_per_ip = max_per_ip
        self._opens = TokenBuckets(per_minute, burst, clock)
        self._by_ip: dict[str, int] = {}
        self._total = 0
        self.refused = 0
        self.throttled = 0

    def admit(self, ip: str) -> bool:
        if not self._opens.take(ip):
            self.throttled += 1
            return False
        n = self._by_ip.get(ip, 0)
        if self._total >= self.max_total or n >= self.max_per_ip:
            self.refused += 1
            return False
        self._by_ip[ip] = n + 1
        self._total += 1
        return True

    def release(self, ip: str) -> None:
        n = self._by_ip.get(ip, 0)
        if n <= 0:
            return
        if n == 1:
            del self._by_ip[ip]
        else:
            self._by_ip[ip] = n - 1
        self._total -= 1

    def __len__(self) -> int:
        return self._total


class SnapshotCache:
    """The snapshot as text, rebuilt when the round moves on or after
    `max_age` seconds (who's online changes between blocks too)."""

    def __init__(self, build: Callable[[], dict], round_of: Callable[[], int],
                 max_age: float = 2.0, clock: Callable[[], float] = time.monotonic):
        self._build = build
        self._round_of = round_of
        self._max_age = max_age
        self._clock = clock
        self._round: int | None = None
        self._at = 0.0
        self._text = ""
        self.builds = 0

    def text(self) -> str:
        now = self._clock()
        rnd = self._round_of()
        if rnd != self._round or now - self._at > self._max_age:
            self._text = json.dumps(self._build(), separators=(",", ":"))
            self._round = rnd
            self._at = now
            self.builds += 1
        return self._text
