"""ASA metadata: ticker, name, decimals, logo, and whether a public list
vouches for it. Read once per asset from algod, then kept in Postgres (or,
without a database, in a JSON file)."""

import asyncio
import json
import logging
import time
import unicodedata
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlsplit

import httpx

log = logging.getLogger(__name__)

TINYMAN_LIST_URL = "https://asa-list.tinyman.org/assets.json"
LOGO_URL = "https://asa-list.tinyman.org/assets/{id}/icon.png"
# Where logos may come from: the page loads them straight from these hosts.
LOGO_HOSTS = frozenset({"asa-list.tinyman.org", "algorand-wallet-mainnet.b-cdn.net"})

ALGO = 0
USDC = 31566704
USDT = 312769
# What we take as $1. Not USDt: on Algorand it trades below its peg
# (Vestige: $0.96 on 11-04, $0.84 on 12-04; the Tinyman USDC/USDt and
# USDt/ALGO pools agree), so it's priced from its pools like any asset.
USD_STABLES = {USDC}
# ALGO-backed tokens: quoted against ALGO like ALGO itself is.
LSTS = {1134696561, 793124631, 2537013734, 1185173782}  # xALGO, gALGO, tALGO, mALGO


@dataclass
class Asset:
    id: int
    ticker: str
    name: str
    decimals: int
    total: int = 0
    url: str = ""
    creator: str = ""
    listed: bool = False      # on Tinyman's public asset list
    logo: str | None = None
    provisional: bool = False  # a read failed; retried later, never cached

    def public(self) -> dict:
        """What the page gets: text cleaned, a logo only from a known host."""
        return {"id": self.id,
                "ticker": clean_text(self.ticker, 16) or f"#{self.id}",
                "name": clean_text(self.name, 64) or f"ASA {self.id}",
                "decimals": self.decimals, "listed": self.listed, "logo": safe_logo(self.logo)}


def clean_text(s: str, limit: int) -> str:
    """Chain text fit to show: no control, format (bidi overrides, zero-width
    characters), private-use or unassigned characters, whitespace collapsed,
    at most `limit` characters. A scam name can't reorder or hide its text."""
    kept = "".join(" " if ch.isspace() else ch for ch in s
                   if ch.isspace() or unicodedata.category(ch)[0] != "C")
    return " ".join(kept.split())[:limit]


def storable_text(s: str | None) -> str:
    """Chain text the database takes: Postgres refuses a NUL and half a
    surrogate pair, and a refused token name would fail its whole round.
    (algod leaves such names out today; we don't rely on it.)"""
    return (s or "").replace("\x00", "").encode("utf-8", "ignore").decode()


def safe_logo(url: str | None) -> str | None:
    """The logo URL if it's https on a host the page may load from (its CSP
    allows these only), else None (the page draws an avatar)."""
    if not url:
        return None
    try:
        u = urlsplit(url)
    except ValueError:
        return None
    return url if u.scheme == "https" and u.hostname in LOGO_HOSTS else None


ALGO_ASSET = Asset(ALGO, "ALGO", "Algorand", 6, 10_000_000_000 * 10**6,
                   "https://algorand.co", "", True, LOGO_URL.format(id=0))


class AssetBook:
    def __init__(self, algod, cache_path: Path | None):
        self._algod = algod
        self._path = cache_path
        self._assets: dict[int, Asset] = {ALGO: ALGO_ASSET}
        self._listed: dict[int, dict] = {}
        self._pending: dict[int, asyncio.Future] = {}
        self._retry_at: dict[int, float] = {}
        self._dirty = False
        self._unsaved: set[int] = set()   # fetched, not yet in the database
        self._sem = asyncio.Semaphore(8)
        if cache_path is not None:
            self._load()

    def _load(self) -> None:
        try:
            for d in json.loads(self._path.read_text()):
                a = Asset(**d)
                self._assets[a.id] = a
        except FileNotFoundError:
            pass
        except Exception as e:
            log.warning("asset cache %s unreadable (%s); starting empty", self._path, e)

    def load_rows(self, rows) -> None:
        """Assets stored in the database (see `Store.load_assets`)."""
        for d in rows:
            a = Asset(**d)
            self._apply_listing(a)
            self._assets[a.id] = a

    def unsaved(self) -> list[Asset]:
        return [a for i in self._unsaved
                if (a := self._assets.get(i)) is not None and not a.provisional]

    def mark_saved(self, assets) -> None:
        for a in assets:
            self._unsaved.discard(a.id)

    def save(self) -> None:
        if not self._dirty or self._path is None:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps([
            asdict(a) for a in self._assets.values() if a.id != ALGO and not a.provisional
        ]))
        tmp.replace(self._path)
        self._dirty = False

    async def load_public_list(self) -> None:
        """Tinyman's asset list: names, tickers and logos people recognise."""
        try:
            async with httpx.AsyncClient(timeout=30, follow_redirects=True) as c:
                r = await c.get(TINYMAN_LIST_URL)
                r.raise_for_status()
                data = r.json()
        except Exception as e:
            log.warning("Tinyman asset list: %s", e)
            return
        self._listed = {int(k): v for k, v in data.items() if not v.get("deleted")}
        for aid, a in self._assets.items():
            self._apply_listing(a)
        log.info("Tinyman asset list: %d assets", len(self._listed))

    def _apply_listing(self, a: Asset) -> None:
        entry = self._listed.get(a.id)
        if entry is None:
            return
        a.listed = True
        a.logo = (entry.get("logo") or {}).get("png") or LOGO_URL.format(id=a.id)
        if entry.get("unit_name"):
            a.ticker = entry["unit_name"]
        if entry.get("name"):
            a.name = entry["name"]

    def get(self, asset_id: int) -> Asset | None:
        return self._assets.get(asset_id)

    def tickers(self) -> list[tuple[int, str, bool]]:
        """(id, ticker, on Tinyman's list) of every asset read: $TICKER in
        the chat (adx.chat.Tickers)."""
        return [(a.id, a.ticker, a.listed) for a in self._assets.values() if not a.provisional]

    def vouched(self, asset_id: int) -> bool:
        """ALGO, or an asset on Tinyman's public list. Anything else is named
        by whoever made it, and priced by whatever pool they wash-trade."""
        a = self._assets.get(asset_id)
        return a is not None and a.listed

    def decimals(self) -> dict[int, int]:
        return {k: a.decimals for k, a in self._assets.items()}

    def decimals_known(self, asset_id: int) -> bool:
        """Whether an asset's decimals are its own (read from the chain, or
        Tinyman's list), not 0 because its first read failed."""
        a = self._assets.get(asset_id)
        return a is not None and (not a.provisional or a.listed)

    async def ensure(self, ids) -> None:
        """Make sure every id has metadata (fetched concurrently)."""
        now = time.monotonic()
        missing = [
            i for i in set(ids)
            if i not in self._assets or self._retry_at.get(i, now + 1) <= now
        ]
        if missing:
            await asyncio.gather(*(self._fetch(i) for i in missing))

    async def _fetch(self, asset_id: int) -> None:
        fut = self._pending.get(asset_id)
        if fut is not None:
            await fut
            return
        fut = self._pending[asset_id] = asyncio.get_running_loop().create_future()
        try:
            async with self._sem:
                info = await self._algod.asset(asset_id)
            p = (info or {}).get("params") or {}
            a = Asset(
                id=asset_id,
                ticker=storable_text(p.get("unit-name")).strip() or f"#{asset_id}",
                name=storable_text(p.get("name")).strip() or f"ASA {asset_id}",
                decimals=p.get("decimals", 0),
                total=p.get("total", 0),
                url=storable_text(p.get("url")),
                creator=p.get("creator", "") or "",
            )
            self._apply_listing(a)
            self._assets[asset_id] = a
            self._retry_at.pop(asset_id, None)
            self._dirty = True
            self._unsaved.add(asset_id)
        except Exception as e:
            log.warning("asset %s: %s", asset_id, e)
            self._retry_at[asset_id] = time.monotonic() + 60
            if asset_id not in self._assets:
                a = Asset(asset_id, f"#{asset_id}", f"ASA {asset_id}", 0, provisional=True)
                self._apply_listing(a)
                listed = self._listed.get(asset_id)
                if listed is not None:
                    a.decimals = int(listed.get("decimals", 0))
                self._assets[asset_id] = a
        finally:
            fut.set_result(None)
            self._pending.pop(asset_id, None)
