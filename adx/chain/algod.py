"""A small async algod client: blocks, status, and the few state reads the
registry needs. Retries transient errors; a round not made yet is None.

Every request is metered per UTC day (requests, and bytes as received, i.e.
compressed). Nodely's free tier has a daily quota per IP (5 GB or 200k
requests until 2027-01-01, then 2 GB or 128k), shared by everything on the
same IP: so a daily cap pauses us until 00:00 UTC before we eat the others'
share, and a 403 (Nodely's "daily quota exceeded", or a burst refused)
pauses us too, longer for each in a row (Usage.refused), instead of piling
up refused requests, which count toward the quota.

With a fallback (a second algod), what the paused source would have been
asked goes there instead, so the follower keeps up. The source is tried
again as each pause ends, and used again from its first answer.
"""

import asyncio
import base64
import logging
import time
from datetime import UTC, date, datetime, timedelta

import httpx

log = logging.getLogger(__name__)


def utc_day(now: float | None = None) -> date:
    return datetime.fromtimestamp(time.time() if now is None else now, UTC).date()


def next_utc_midnight(now: float | None = None) -> float:
    d = utc_day(now) + timedelta(days=1)
    return datetime(d.year, d.month, d.day, tzinfo=UTC).timestamp()


class BudgetExhausted(Exception):
    """The day's budget is spent (or the source refused us): no requests
    until `until` (epoch seconds)."""

    def __init__(self, reason: str, until: float):
        super().__init__(reason)
        self.reason = reason
        self.until = until


class Usage:
    """Requests and bytes sent to the source today (UTC), with optional
    daily caps (0 = none)."""

    WARN_AT = 0.8
    # After a 403: a pause of REFUSED_FIRST seconds, doubled by each 403 in
    # a row up to REFUSED_MAX; a success ends the run. Nodely also answers
    # 403 to a burst, and a pause to 00:00 UTC froze the follower for the
    # rest of the day; past the quota, the probes cost ~24 refused requests.
    REFUSED_FIRST = 300.0
    REFUSED_MAX = 3600.0

    def __init__(self, max_requests: int = 0, max_bytes: int = 0):
        self.max_requests = max_requests
        self.max_bytes = max_bytes
        self.day = utc_day()
        self.requests = 0
        self.bytes = 0
        self.refused_until = 0.0   # set by a 403
        self.refusals = 0          # 403s in a row
        self._warned = False

    def _roll(self) -> None:
        d = utc_day()
        if d != self.day:
            self.day, self.requests, self.bytes, self._warned = d, 0, 0, False
            self.refusals = 0

    def refused(self, now: float | None = None) -> float:
        """A 403: pause, longer for each in a row. Returns until when."""
        self._roll()
        now = time.time() if now is None else now
        if now < self.refused_until:
            return self.refused_until  # sent alongside the one that paused us
        pause = min(self.REFUSED_FIRST * 2 ** self.refusals, self.REFUSED_MAX)
        self.refusals += 1
        self.refused_until = now + pause
        return self.refused_until

    def answered(self) -> None:
        """A request the source answered (not a 403)."""
        self.refusals = 0

    def seed(self, day: date, requests: int, nbytes: int) -> None:
        """Today's usage so far, as stored by an earlier run."""
        self._roll()
        if day == self.day:
            self.requests = max(self.requests, requests)
            self.bytes = max(self.bytes, nbytes)

    def check(self) -> None:
        self._roll()
        now = time.time()
        if now < self.refused_until:
            raise BudgetExhausted("the source refused us (HTTP 403)", self.refused_until)
        if self.max_requests and self.requests >= self.max_requests:
            raise BudgetExhausted(f"daily cap of {self.max_requests} requests reached",
                                  next_utc_midnight(now))
        if self.max_bytes and self.bytes >= self.max_bytes:
            raise BudgetExhausted(f"daily cap of {self.max_bytes / 1e9:.2f} GB reached",
                                  next_utc_midnight(now))

    def resumes_at(self) -> float:
        """When the source may be asked again (now, if it isn't paused)."""
        try:
            self.check()
        except BudgetExhausted as e:
            return e.until
        return time.time()

    def add(self, nbytes: int) -> None:
        self._roll()
        self.requests += 1
        self.bytes += nbytes
        if not self._warned and self.fraction() >= self.WARN_AT:
            self._warned = True
            log.warning("source usage today: %d requests, %.2f GB: %.0f%% of the daily cap",
                        self.requests, self.bytes / 1e9, 100 * self.fraction())

    def fraction(self) -> float:
        f = 0.0
        if self.max_requests:
            f = max(f, self.requests / self.max_requests)
        if self.max_bytes:
            f = max(f, self.bytes / self.max_bytes)
        return f

    def public(self) -> dict:
        self._roll()
        return {"day": self.day.isoformat(), "requests": self.requests, "bytes": self.bytes,
                "max_requests": self.max_requests, "max_bytes": self.max_bytes,
                "paused_until": self.refused_until if time.time() < self.refused_until else None}


class Algod:
    # The fallback failed (restarting, say): ask it again this soon, not when
    # the source's own pause ends.
    FALLBACK_RETRY = 30.0
    # A block the fallback lacks this far below its tip isn't late: the node
    # doesn't keep it (a non-archival algod holds about the last 1000).
    FALLBACK_GONE = 10

    def __init__(self, url: str, token: str = "", timeout: float = 20.0,
                 usage: Usage | None = None, transport: httpx.AsyncBaseTransport | None = None,
                 max_rate: float = 0.0, fallback: "Algod | None" = None,
                 settle: float = 0.5):
        headers = {"X-Algo-API-Token": token} if token else {}
        self.usage = usage or Usage()
        self._http = httpx.AsyncClient(
            base_url=url.rstrip("/"), headers=headers, timeout=timeout,
            limits=httpx.Limits(max_connections=16, max_keepalive_connections=16),
            transport=transport,
        )
        # Requests started per second at most (0: no limit). The source's
        # rate limit is per IP, shared with anything else on it: catching up
        # after a pause at full speed (6 blocks at once) could get their
        # requests refused.
        self._interval = 1.0 / max_rate if max_rate > 0 else 0.0
        self._next_at = 0.0
        self.fallback = fallback
        self.on_fallback = False   # the last answer came from it
        # Seconds between the fallback's new round and our reads of it: a node
        # is busiest right after a commit, and others may depend on this one.
        self._settle = settle

    async def close(self) -> None:
        await self._http.aclose()
        if self.fallback is not None:
            await self.fallback.close()

    async def _paced(self) -> None:
        if not self._interval:
            return
        now = time.monotonic()
        at = max(now, self._next_at)
        self._next_at = at + self._interval
        if at > now:
            await asyncio.sleep(at - now)

    async def _get(self, path: str, params: dict | None = None,
                   timeout: float | None = None) -> httpx.Response | None:
        """From the source, or from the fallback while the source is paused."""
        try:
            r = await self._ask(path, params, timeout)
        except BudgetExhausted as e:
            if self.fallback is None:
                raise
            return await self._ask_fallback(e, path, params, timeout)
        if self.on_fallback:
            self.on_fallback = False
            log.info("the source answers again: done with the fallback")
        return r

    async def _ask_fallback(self, paused: BudgetExhausted, path: str, params: dict | None,
                            timeout: float | None) -> httpx.Response | None:
        try:
            r = await self.fallback._ask(path, params, timeout, tries=2)
        except (httpx.HTTPError, BudgetExhausted) as e:
            # Its URL may be private: name the error, not the address.
            what = (f"HTTP {e.response.status_code}" if isinstance(e, httpx.HTTPStatusError)
                    else type(e).__name__)
            raise BudgetExhausted(f"{paused.reason}, and the fallback failed ({what})",
                                  min(paused.until, time.time() + self.FALLBACK_RETRY)) from e
        if not self.on_fallback:
            self.on_fallback = True
            log.warning("reading from the fallback until the source answers (%s; next try %s UTC)",
                        paused.reason, time.strftime("%H:%M:%S", time.gmtime(paused.until)))
        return r

    async def _ask(self, path: str, params: dict | None = None,
                   timeout: float | None = None, tries: int = 4) -> httpx.Response | None:
        delay = 0.5
        for attempt in range(tries):
            self.usage.check()
            await self._paced()
            try:
                kw = {"params": params}
                if timeout is not None:
                    kw["timeout"] = timeout
                r = await self._http.get(path, **kw)
            except httpx.TransportError as e:
                self.usage.add(0)  # failed requests count toward a quota too
                if attempt == tries - 1:
                    raise
                log.info("algod %s: %s; retrying", path, e)
            else:
                # On the wire (compressed); a mocked response has no wire count.
                self.usage.add(r.num_bytes_downloaded or len(r.content))
                if r.status_code == 403:
                    until = self.usage.refused()
                    log.warning("algod %s: HTTP 403 %s: pausing until %s UTC (403 #%d in a row)",
                                path, r.text[:120].strip(),
                                time.strftime("%H:%M:%S", time.gmtime(until)),
                                self.usage.refusals)
                    raise BudgetExhausted("the source refused us (HTTP 403)", until)
                self.usage.answered()
                if r.status_code == 404:
                    return None
                if r.status_code in (429, 500, 502, 503, 504) and attempt < tries - 1:
                    log.info("algod %s: HTTP %s; retrying", path, r.status_code)
                else:
                    r.raise_for_status()
                    return r
            await asyncio.sleep(delay)
            delay = min(delay * 2, 8)
        return None

    async def last_round(self) -> int:
        r = await self._get("/v2/status")
        return r.json()["last-round"]

    async def wait_after(self, rnd: int) -> int:
        """Long-poll until a round after `rnd` exists; returns the tip."""
        r = await self._get(f"/v2/status/wait-for-block-after/{rnd}", timeout=40)
        if r is None:
            return await self.last_round()
        if self.on_fallback and self._settle:
            await asyncio.sleep(self._settle)
        return r.json()["last-round"]

    async def block(self, rnd: int) -> bytes | None:
        """Raw msgpack of a block with apply data; None if not made yet."""
        r = await self._get(f"/v2/blocks/{rnd}", params={"format": "msgpack"})
        if r is None and self.on_fallback and await self.last_round() - rnd >= self.FALLBACK_GONE:
            if self.on_fallback:
                raise BudgetExhausted(f"the fallback no longer has round {rnd}",
                                      max(self.usage.resumes_at(), time.time() + 1))
        return None if r is None else r.content

    async def asset(self, asset_id: int) -> dict | None:
        r = await self._get(f"/v2/assets/{asset_id}")
        return None if r is None else r.json()

    async def get_json(self, path: str, params: dict | None = None) -> dict | None:
        """Any GET on this source (an indexer's too), metered and retried
        like the rest; None on a 404."""
        r = await self._get(path, params)
        return None if r is None else r.json()

    async def asset_holding(self, address: str, asset_id: int) -> int:
        """What an account holds of an asset (base units); 0 if it never
        opted in (algod's 404)."""
        r = await self.get_json(f"/v2/accounts/{address}/assets/{asset_id}")
        return int(((r or {}).get("asset-holding") or {}).get("amount") or 0)

    async def money(self) -> int:
        """The ledger's ALGO in accounts (microALGO): /v2/ledger/supply's
        total-money."""
        r = await self.get_json("/v2/ledger/supply")
        return int((r or {}).get("total-money") or 0)

    async def block_ts(self, rnd: int) -> int | None:
        """A round's block time from its header alone (~1 KB)."""
        hdr = await self.get_json(f"/v2/blocks/{rnd}", {"header-only": "true"})
        return None if hdr is None else (hdr.get("block") or {}).get("ts")

    async def application(self, app_id: int) -> dict | None:
        """{"creator": address, "global": {key: int | bytes}}; None if no such app."""
        r = await self._get(f"/v2/applications/{app_id}")
        if r is None:
            return None
        params = r.json().get("params", {})
        return {"creator": params.get("creator", ""),
                "global": decode_state(params.get("global-state") or [])}

    async def box_names(self, app_id: int) -> list[bytes]:
        """The names of an app's boxes; [] if it has none (or no such app)."""
        r = await self.get_json(f"/v2/applications/{app_id}/boxes")
        return [base64.b64decode(b["name"]) for b in (r or {}).get("boxes") or []]

    async def box(self, app_id: int, name: bytes) -> bytes | None:
        """One box's contents; None if there's no such box."""
        r = await self.get_json(f"/v2/applications/{app_id}/box",
                                {"name": "b64:" + base64.b64encode(name).decode()})
        return None if r is None else base64.b64decode(r.get("value", ""))

    async def app_global_state(self, app_id: int) -> dict[str, int | bytes] | None:
        app = await self.application(app_id)
        return None if app is None else app["global"]

    async def local_state(self, address: str, app_id: int) -> dict[str, int | bytes] | None:
        r = await self._get(f"/v2/accounts/{address}/applications/{app_id}")
        if r is None:
            return None
        kv = (r.json().get("app-local-state") or {}).get("key-value") or []
        return decode_state(kv)


def decode_state(kv: list[dict]) -> dict[str, int | bytes]:
    """algod's [{key: b64, value: {type, uint, bytes}}] as {key: int | bytes}."""
    out: dict[str, int | bytes] = {}
    for e in kv:
        key = base64.b64decode(e["key"]).decode("utf-8", "replace")
        v = e["value"]
        out[key] = v.get("uint", 0) if v.get("type") == 2 else base64.b64decode(v.get("bytes", ""))
    return out
