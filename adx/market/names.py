"""Names for addresses, so the tape can say who's who.

Four kinds, strongest first; the page styles each its own way:

  - label:    our curated list (adx/market/labels.json). Every entry cites a
              public source, shown on hover: a wrong "Binance" would tell
              people who is selling when it isn't, so nothing is guessed.
  - protocol: accounts our own code knows: Folks Finance's apps and reserve,
              xALGO staking, Tinyman's, Pact's and STAMM's apps, the HogSwap
              router, our donation address.
  - pool:     a DEX pool we've seen trade ("Tinyman ALGO/USDC pool").
  - nfd:      the account's NFD (.algo name), from NFDomains' reverse lookup.
              Only NFDs whose owner proved they hold the address (a verified
              address, the lookup's default), but the name is whatever they
              registered: anyone can register "binance.algo", so the page
              marks these as self-registered.

NFD names are looked up in the background, 20 addresses a request and one
request every LOOKUP_EVERY seconds at most, and kept for a day (misses for
12 hours). Each block carries the names already known for its addresses;
new ones go out as a "names" message when their lookup answers.
"""

import asyncio
import json
import logging
import re
import time
from collections import OrderedDict
from pathlib import Path

import httpx
from algosdk import encoding
from algosdk.logic import get_application_address

from adx.decode import pact_v2, tinyman_v1, tinyman_v2
from adx.decode.events import FOLKS_LOANS, XALGO_APP_ID
from adx.decode.swap import (PROTOCOL_NAMES, PROTOCOL_PACT_CL, PROTOCOL_PACT_STABLE,
                             PROTOCOL_PACT_WEIGHTED)
from adx.market.assets import AssetBook, clean_text
from adx.market.live import quote_rank
from adx.market.pools import PACT_DEPLOYERS, PACT_FACTORIES, STAMM_FACTORIES, Pool, PoolBook

log = logging.getLogger(__name__)

LABELS_PATH = Path(__file__).with_name("labels.json")
LABEL_CATEGORIES = frozenset({"exchange", "foundation", "company", "fund", "protocol", "other"})
NAME_MAX = 40

NFD_URL = "https://api.nf.domains/nfd/lookup"
NFD_BATCH = 20                  # the lookup takes at most 20 addresses
LOOKUP_EVERY = 2.0              # seconds between requests, at most
NFD_TTL = 24 * 3600
NFD_MISS_TTL = 12 * 3600
MAX_CACHED = 100_000
MAX_QUEUED = 5_000
ERROR_PAUSE_MAX = 600.0
# What an NFD name can be: lowercase letters and digits, a name and at most
# one segment above it, ".algo" at the end. Anything else isn't shown.
NFD_NAME = re.compile(r"^(?:[a-z0-9]{1,63}\.){1,2}algo$")

# Folks Finance V2's lending pools, by asset, and its reserve, which takes
# the fees.
FOLKS_POOLS = {
    971368268: "ALGO", 971370097: "gALGO", 2611131944: "xALGO", 3073474613: "tALGO",
    971372237: "USDC", 971372700: "USDt", 1060585819: "GARD", 1247053569: "EURS",
    971373361: "goBTC", 971373611: "goETH", 1067289273: "WBTC", 1067289481: "WETH",
    1166977433: "WAVAX", 1166980669: "WSOL", 1216434571: "WLINK", 1258515734: "GOLD",
    1258524099: "SILVER", 1044267181: "OPUL", 1166982094: "WMPL",
}
FOLKS_RESERVE = "Q5Q5FC5PTYQIUX5PGNTEW22UJHJHVVUEMMWV2LSG6MGT33YQ54ST7FEIGA"
# Routers whose app address hands swaps to pools for their users, by app id
# (each from its maker's own SDK). The web keeps the same list
# (web/src/lib/routers.ts) to name a trade's router.
ROUTERS = {
    3687031461: "HogSwap",   # LiquiHog's HogSwap v3 (hogswap-v3-py-sdk ROUTER_APP_ID)
}
# A pool's kind after its venue's name, where it isn't plain "pool".
POOL_KINDS = {PROTOCOL_PACT_STABLE: "stable pool", PROTOCOL_PACT_WEIGHTED: "weighted pool",
              PROTOCOL_PACT_CL: "concentrated pool"}


def protocol_names(donation_address: str = "") -> dict[str, str]:
    """Accounts our own code knows, by address."""
    out = {get_application_address(app): f"Folks Finance {name} loans"
           for app, name in FOLKS_LOANS.items()}
    out.update({get_application_address(app): f"Folks Finance {asset} pool"
                for app, asset in FOLKS_POOLS.items()})
    out[FOLKS_RESERVE] = "Folks Finance reserve"
    out[get_application_address(XALGO_APP_ID)] = "Folks xALGO staking"
    out[get_application_address(tinyman_v2.VALIDATOR_APP_ID)] = "Tinyman v2 app"
    out[get_application_address(tinyman_v1.VALIDATOR_APP_ID)] = "Tinyman v1.1 app"
    out.update({get_application_address(app): "Pact pool factory" for app in PACT_FACTORIES})
    out.update({a: "Pact deployer" for a in PACT_DEPLOYERS})
    out.update({get_application_address(app): "LiquiHog STAMM pool factory"
                for app in STAMM_FACTORIES})
    out[get_application_address(pact_v2.FACTORY_APP)] = "Pact v2 pool factory"
    out[get_application_address(pact_v2.VAULT_APP)] = "Pact vault"
    out.update({get_application_address(app): f"{name} router" for app, name in ROUTERS.items()})
    if donation_address:
        out[donation_address] = "AlgoAlgo donations"
    return out


def load_labels(path: Path) -> dict[str, dict]:
    """The curated list: {"labels": [{"address", "name", "category",
    "source"}, ...]}. An entry without a valid address, a name or a source
    is skipped (and logged): a label nobody can check isn't shown."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except Exception as e:
        log.error("address labels %s unreadable (%s): none shown", path, e)
        return {}
    out: dict[str, dict] = {}
    for i, e in enumerate(data.get("labels", []) if isinstance(data, dict) else []):
        if not isinstance(e, dict):
            log.warning("address label #%d is not an object: skipped", i)
            continue
        addr = e.get("address")
        name = clean_text(str(e.get("name") or ""), NAME_MAX)
        source = str(e.get("source") or "").strip()
        category = e.get("category", "other")
        if not (isinstance(addr, str) and encoding.is_valid_address(addr)):
            log.warning("address label #%d: not a valid address: skipped", i)
        elif not name or not source.startswith("https://"):
            log.warning("address label %s: needs a name and an https source: skipped", addr)
        elif category not in LABEL_CATEGORIES:
            log.warning("address label %s: unknown category %r: skipped", addr, category)
        else:
            out[addr] = {"name": name, "kind": "label", "cat": category, "src": source}
    return out


def ticker(assets: AssetBook, aid: int) -> str:
    """As the page prints it (web/src/lib/format.ts tickerOf): an asset no
    public list vouches for carries its id, so a fake "USDC" can't pass."""
    a = assets.get(aid)
    if a is None:
        return f"#{aid}"
    t = a.public()["ticker"]
    return t if a.listed or t == f"#{aid}" else f"{t} #{aid}"


def pool_name(p: Pool, assets: AssetBook) -> str:
    """"Tinyman ALGO/USDC pool": base first, the more money-like asset
    second (the tape's own order)."""
    a, b = p.asset_a, p.asset_b
    if quote_rank(a) < quote_rank(b):
        a, b = b, a
    venue = PROTOCOL_NAMES.get(p.protocol_id, "DEX")
    kind = POOL_KINDS.get(p.protocol_id, "pool")
    return f"{venue} {ticker(assets, a)}/{ticker(assets, b)} {kind}"


class RateLimited(Exception):
    def __init__(self, seconds: float):
        super().__init__(f"rate limited for {seconds:.0f} s")
        self.seconds = seconds


class NfdClient:
    """NFDomains' reverse lookup: which NFD each address is a verified
    address of."""

    def __init__(self, url: str = NFD_URL, transport: httpx.AsyncBaseTransport | None = None,
                 timeout: float = 10.0):
        self._url = url
        self._http = httpx.AsyncClient(timeout=timeout, transport=transport,
                                       headers={"User-Agent": "AlgoAlgo"})

    async def lookup(self, addresses: list[str]) -> dict[str, str]:
        """{address: name} for those that have one. Raises RateLimited on a
        429, httpx errors on anything else that isn't an answer."""
        r = await self._http.get(self._url, params=[("address", a) for a in addresses]
                                 + [("view", "tiny")])
        if r.status_code == 404:     # none of them has one: a normal answer
            return {}
        if r.status_code == 429:
            try:
                secs = float(r.json().get("secsRemaining", 60))
            except Exception:
                secs = 60.0
            raise RateLimited(max(1.0, min(secs, 3600.0)))
        r.raise_for_status()
        data = r.json()
        out = {}
        if not isinstance(data, dict):
            return out
        for a in addresses:
            rec = data.get(a)
            if not isinstance(rec, dict) or rec.get("expired"):
                continue
            name = rec.get("name")
            # A verified address of the NFD (its owner signed for it), as
            # the lookup's default promises: checked, not assumed.
            if (isinstance(name, str) and NFD_NAME.match(name)
                    and a in (rec.get("caAlgo") or [])):
                out[a] = name
        return out

    async def close(self) -> None:
        await self._http.aclose()


class Names:
    def __init__(self, pools: PoolBook, assets: AssetBook, donation_address: str = "",
                 labels_path: Path | None = LABELS_PATH, client: NfdClient | None = None):
        self._pools = pools
        self._assets = assets
        self._fixed: dict[str, dict] = {
            a: {"name": n, "kind": "protocol"} for a, n in protocol_names(donation_address).items()
        }
        if labels_path is not None:
            self._fixed.update(load_labels(labels_path))   # a curated label wins
        self._nfd: OrderedDict[str, tuple[str | None, float]] = OrderedDict()
        self._queue: OrderedDict[str, None] = OrderedDict()
        self._client = client
        self.paused_until = 0.0
        self.requests = self.found = self.failures = 0

    def get(self, address: str) -> dict | None:
        rec = self._fixed.get(address)
        if rec is not None:
            return rec
        p = self._pools.pools.get(address)
        if p is not None:
            return {"name": pool_name(p, self._assets), "kind": "pool"}
        hit = self._nfd.get(address)
        if hit is not None and hit[0]:
            return {"name": hit[0], "kind": "nfd"}
        return None

    def of(self, addresses, lookup: bool = True) -> dict[str, dict]:
        """The names known for `addresses`; with `lookup`, the others are
        queued for an NFD lookup (newest first out of a full queue)."""
        out = {}
        now = time.time()
        for a in addresses:
            if not a:
                continue
            rec = self.get(a)
            if rec is not None:
                out[a] = rec
            if lookup and (rec is None or rec["kind"] == "nfd"):
                self._want(a, now)   # unknown, or an NFD name due a refresh
        return out

    def _want(self, a: str, now: float) -> None:
        if self._client is None or a in self._fixed or a in self._pools.pools:
            return
        hit = self._nfd.get(a)
        if hit is not None and now - hit[1] < (NFD_TTL if hit[0] else NFD_MISS_TTL):
            return
        self._queue[a] = None
        self._queue.move_to_end(a)
        while len(self._queue) > MAX_QUEUED:
            self._queue.popitem(last=False)

    def _remember(self, a: str, name: str | None, now: float) -> None:
        self._nfd[a] = (name, now)
        self._nfd.move_to_end(a)
        while len(self._nfd) > MAX_CACHED:
            self._nfd.popitem(last=False)

    def stats(self) -> dict:
        return {"queued": len(self._queue), "cached": len(self._nfd),
                "named": sum(1 for n, _ in self._nfd.values() if n),
                "requests": self.requests, "found": self.found, "failures": self.failures,
                "paused": self.paused_until > time.time()}

    async def lookup_once(self) -> dict[str, dict]:
        """One request for the oldest queued addresses: the names it found,
        or {} (nothing queued, paused, or it failed: they stay queued)."""
        if self._client is None or not self._queue or time.time() < self.paused_until:
            return {}
        batch = []
        while self._queue and len(batch) < NFD_BATCH:
            batch.append(self._queue.popitem(last=False)[0])
        self.requests += 1
        try:
            found = await self._client.lookup(batch)
        except RateLimited as e:
            self._requeue(batch)
            self.paused_until = time.time() + e.seconds
            log.warning("NFD lookups paused for %.0f s: rate limited", e.seconds)
            return {}
        except Exception as e:
            self._requeue(batch)
            self.failures += 1
            pause = min(ERROR_PAUSE_MAX, LOOKUP_EVERY * 2 ** min(self.failures, 10))
            self.paused_until = time.time() + pause
            log.warning("NFD lookup failed (%s): pausing %.0f s", e, pause)
            return {}
        self.failures = 0
        now = time.time()
        new = {}
        for a in batch:
            name = found.get(a)
            self._remember(a, name, now)
            if name:
                new[a] = {"name": name, "kind": "nfd"}
        self.found += len(new)
        return new

    def _requeue(self, batch: list[str]) -> None:
        for a in reversed(batch):
            self._queue[a] = None
            self._queue.move_to_end(a, last=False)

    async def run(self, publish) -> None:
        """Look names up for good; each batch's new names go to `publish`
        as one "names" message."""
        while True:
            await asyncio.sleep(LOOKUP_EVERY)
            try:
                new = await self.lookup_once()
            except Exception:
                log.exception("NFD lookups: unexpected error")
                continue
            if new:
                publish({"t": "names", "names": new})

    async def close(self) -> None:
        if self._client is not None:
            await self._client.close()
