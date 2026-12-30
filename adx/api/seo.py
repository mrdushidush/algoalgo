"""Pages a crawler can read: /coin?id=N with its coin's head and numbers,
and /sitemap.xml.

The site is a static export, so one /coin page reads its coin from the query
string in the browser: every coin's page came as the same HTML, with the home
page's title and nothing about the coin. A crawler that runs no JavaScript
(AI search and answer engines, link previews) saw ~20 words of navigation.

Here /coin is that exported coin.html with its head made the coin's (title,
description, share-card text, canonical, robots, JSON-LD) and an "About"
block before </body>: the coin's numbers from the asset table
(adx.api.compat), in sentences. React skips an unexpected tag at the end of
<body> while it hydrates; the coin view then moves the block in under its
trades (web/src/components/CoinView.tsx).

A coin is indexed if it holds at least MIN_TVL_USD in its pools and isn't a
look-alike (not on Tinyman's list, with a ticker or name that reads as a
listed coin's: adx.market.lookalike): a fake "USDC" must not get a page
titled "USDC price", nor a button to buy it. The rest are noindex, and
/sitemap.xml lists the home page, /assets and the indexed coins. A shared
link to a coin that isn't on the list says so.

The exported files come from ADX_SITE_DIR (the release the site's symlink
points at, read again when it moves); the site's URL from ADX_SITE_URL, or
from the Sitemap line of the robots.txt beside them (built for that URL).
"""

import html
import json
import math
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path

from adx.api.compat import Row, pool_value_algo
from adx.decode.swap import (PACT_V2_PROTOCOLS, PROTOCOL_NAMES, PROTOCOL_PACT,
                             PROTOCOL_PACT_STABLE, PROTOCOL_TINYMAN_V2)
from adx.market.assets import ALGO, USDC
from adx.market.lookalike import skeletons

MIN_TVL_USD = 1000.0     # the page's own line between a coin and dust
TOP_POOLS = 5            # pools named in a coin's About block
WINDOWS = (("1h", "in the last hour"), ("1d", "in 24 hours"), ("7d", "in 7 days"))


def parse_coin_id(raw: str | None) -> int | None:
    """As web/src/lib/coin.ts: 1-19 digits, a safe integer."""
    if not raw or not re.fullmatch(r"\d{1,19}", raw):
        return None
    n = int(raw)
    return n if n < 2**53 else None


# -- numbers in words -------------------------------------------------------

def _small(x: float) -> str:
    """Four significant digits, never in exponent form."""
    digits = max(0, 3 - math.floor(math.log10(abs(x))))
    return f"{x:.{digits}f}"


def price(x: float, unit: str = "$") -> str:
    """A price: $43,210.55, $0.8123, $0.00001235; with unit "ALGO",
    "12.35 ALGO"."""
    if not math.isfinite(x) or x <= 0:
        return "—"
    s = f"{x:,.2f}" if x >= 1 else _small(x)
    return f"${s}" if unit == "$" else f"{s} {unit}"


def compact(x: float, unit: str = "$") -> str:
    """An amount: $1.21M, $45.2k, $812.40; "21M" with no unit."""
    if not math.isfinite(x):
        return "—"
    for size, suffix in ((1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "k")):
        if abs(x) >= size:
            s = f"{x / size:.3g}{suffix}"
            break
    else:
        s = (f"{x:,.2f}" if unit == "$" else f"{x:,.4g}") if x else "0"
    return f"${s}" if unit == "$" else s


def change(now: float | None, then: float | None) -> str | None:
    if not now or not then or then <= 0:
        return None
    c = (now / then - 1) * 100
    return "0.0%" if abs(c) < 0.05 else f"{c:+.1f}%"


def _norm(s: str | None) -> str:
    return re.sub(r"[^0-9a-z]", "", (s or "").casefold())


# -- one coin ----------------------------------------------------------------

@dataclass
class PoolLine:
    pair: str          # "goBTC/ALGO"
    venue: str         # "Tinyman"
    usd: float


@dataclass
class Coin:
    """What a coin's page says about it, in USD."""
    id: int
    ticker: str
    name: str
    listed: bool
    usd: float | None
    algo: float | None
    changes: list[tuple[str, str]] = field(default_factory=list)   # ("+1.2%", "in 24 hours")
    swaps_1d: int = 0
    volume_1d: float = 0.0
    volume_7d: float = 0.0
    tvl: float = 0.0
    pools: list[PoolLine] = field(default_factory=list)
    pool_count: int = 0
    venues: list[str] = field(default_factory=list)
    market_cap: float | None = None
    fdv: float | None = None
    circulating: float | None = None
    supply: float = 0.0
    created: int = 0
    lookalike: bool = False

    @property
    def label(self) -> str:
        return self.ticker or self.name or f"ASA {self.id}"

    @property
    def indexable(self) -> bool:
        if self.id == ALGO:
            return True
        return self.usd is not None and self.tvl >= MIN_TVL_USD and not self.lookalike


def listed_names(rows: dict[int, Row], assets) -> set[str]:
    """What the tickers and names of the coins on Tinyman's list (and
    ALGO's) read as: an unlisted coin that reads as one is a look-alike."""
    out = set(skeletons("ALGO") | skeletons("Algorand"))
    for r in rows.values():
        a = assets.get(r.id)
        if a is not None and a.listed:
            out |= skeletons(r.ticker) | skeletons(r.name)
    return out


def describe(r: Row, ing, listed: set[str]) -> Coin:
    """Row `r` of the asset table, with its pools, as its page says it."""
    algo_usd = ing.prices.algo_usd or 0.0
    a = ing.assets.get(r.id)
    is_listed = r.id == ALGO or (a is not None and a.listed)
    ticker = "ALGO" if r.id == ALGO else (r.ticker or "")
    name = "Algorand" if r.id == ALGO else (r.name or "")

    def usd(algo_value: float | None) -> float | None:
        return None if algo_value is None or not algo_usd else algo_value * algo_usd

    changes = []
    for key, words in WINDOWS:
        then = r.then.get(key)
        c = change(r.usd, then[0] if then else None)
        if c is not None:
            changes.append((c, words))

    lines, venues = [], []
    for p in ing.pools.of(r.id):
        value = pool_value_algo(p, ing.prices) * algo_usd
        if value <= 0:
            continue
        other = p.other(r.id)
        oa = ing.assets.get(other)
        other_ticker = "ALGO" if other == ALGO else (oa.public()["ticker"] if oa else f"#{other}")
        venue = PROTOCOL_NAMES.get(p.protocol_id, "?")
        lines.append(PoolLine(f"{ticker or name}/{other_ticker}", venue, value))
    lines.sort(key=lambda x: -x.usd)
    for ln in lines:
        if ln.venue not in venues:
            venues.append(ln.venue)

    return Coin(
        id=r.id, ticker=ticker, name=name, listed=is_listed,
        usd=r.usd if r.algo is not None else None, algo=r.algo, changes=changes,
        swaps_1d=r.swaps.get("1d", 0), volume_1d=r.vol_usd.get("1d", 0.0),
        volume_7d=r.vol_usd.get("7d", 0.0), tvl=usd(r.tvl_algo) or 0.0,
        pools=lines[:TOP_POOLS], pool_count=len(lines), venues=venues,
        market_cap=usd(r.market_cap_algo()), fdv=usd(r.fdv_algo()),
        circulating=r.circulating, supply=r.supply, created=r.created_at,
        lookalike=not is_listed and bool((skeletons(ticker) | skeletons(name)) & listed),
    )


# Whose own app swaps in a pool. Tinyman's first contracts and LiquiHog: none
# we link to.
TRADE_APPS = {PROTOCOL_TINYMAN_V2: "tinyman", PROTOCOL_PACT: "pact", PROTOCOL_PACT_STABLE: "pact",
              **dict.fromkeys(PACT_V2_PROTOCOLS, "pact")}


# What most people hold: a pool with one of these is linked before a deeper
# one with another coin, unless it holds under this share of that one's value.
TRADE_WITH = (ALGO, USDC)
TRADE_WITH_SHARE = 0.1


def trade_at(aid: int, ing) -> dict | None:
    """Where to trade the coin among the DEXes the page links to: the app and
    the asset it's bought with there ({"dex": "pact", "with": 0}). Its deepest
    pool with ALGO or USDC, or its deepest of all if those are tiny beside it."""
    best, out = 0.0, None
    held, held_out = 0.0, None
    for p in ing.pools.of(aid):
        app = TRADE_APPS.get(p.protocol_id)
        value = pool_value_algo(p, ing.prices) if app else 0.0
        other = p.other(aid)
        if value > best:
            best, out = value, {"dex": app, "with": other}
        if value > held and other in TRADE_WITH:
            held, held_out = value, {"dex": app, "with": other}
    return held_out if held_out and held >= TRADE_WITH_SHARE * best else out


def numbers(c: Coin, r: Row, ing) -> dict:
    """The key numbers under a coin's price, in USD (None: unknown): its
    price now and a day ago, volume over a day, TVL, market cap, when it was
    created (unix s), whether it's on Tinyman's list, whether it passes for a
    coin that is, and where to trade it (a look-alike: nowhere)."""
    then = r.then.get("1d")
    return {"p": c.usd, "then_1d": then[0] if then else None, "v_1d": round(c.volume_1d, 2),
            "tvl": c.tvl, "mc": c.market_cap, "created": c.created or None,
            "listed": c.listed, "lookalike": c.lookalike,
            "trade": None if c.lookalike else trade_at(c.id, ing)}


def _and(items: list[str]) -> str:
    if len(items) <= 1:
        return "".join(items)
    return ", ".join(items[:-1]) + " and " + items[-1]


def _when(ts: int) -> str:
    return time.strftime("%Y-%m-%d %H:%M UTC", time.gmtime(ts))


def title(c: Coin) -> str:
    if c.id == ALGO:
        return "ALGO price: live chart and every swap on Algorand's DEXes · AlgoAlgo"
    who = c.label
    if c.name and c.ticker and _norm(c.name) != _norm(c.ticker) and len(c.name) <= 24:
        who = f"{c.name} ({c.ticker})"
    return f"{who} price: live chart and swaps on Algorand · AlgoAlgo"


def description(c: Coin) -> str:
    parts = [f"{c.label} on Algorand: {price(c.usd) if c.usd else 'no price yet'}"]
    day = next((ch for ch, words in c.changes if words == "in 24 hours"), None)
    if day:
        parts.append(f"{day} in 24h")
    if c.volume_1d:
        parts.append(f"{compact(c.volume_1d)} traded in 24h")
    if c.tvl:
        on = f" on {_and(c.venues)}" if c.venues else ""
        parts.append(f"TVL {compact(c.tvl)}{on}")
    if c.lookalike:
        warn = f"Not the verified coin of that name, asset id {c.id}. "
    elif not c.listed:
        warn = f"Unverified, asset id {c.id}. "
    else:
        warn = ""
    return warn + ", ".join(parts) + ". Live chart and every swap as it lands. Free, no sign-up."


def about_html(c: Coin, now: int) -> str:
    """The About block: the coin's numbers in sentences, as of `now`."""
    e = html.escape
    label = e(c.label)
    ps = []

    if c.id == ALGO:
        who = "<strong>ALGO</strong> is Algorand's own coin."
    else:
        named = e(c.name) if c.name and _norm(c.name) != _norm(c.ticker) else ""
        who = (f"<strong>{named or label}</strong>" + (f" ({label})" if named else "")
               + f" is Algorand Standard Asset {c.id}")
        if c.listed:
            who += ", on Tinyman's verified list."
        elif c.lookalike:
            who += (". It has the name of a coin on Tinyman's verified list and is not that "
                    f"coin: check the id ({c.id}) before you trade it.")
        else:
            who += (". It is not on Tinyman's verified list: anyone can give an asset any "
                    f"name, so check that its id is {c.id} before you trade it.")
        if c.created:
            who += f" Created {time.strftime('%Y-%m-%d', time.gmtime(c.created))}."
    ps.append(who)

    if c.usd:
        s = f"As of {_when(now)} it trades at {price(c.usd)}"
        if c.algo and c.id != ALGO:
            s += f" ({e(price(c.algo, 'ALGO'))})"
        s += " on Algorand's DEXes"
        if c.changes:
            s += ": " + _and([f"{ch} {words}" for ch, words in c.changes])
        ps.append(s + ".")
    else:
        ps.append(f"As of {_when(now)} no pool we follow prices it.")

    week = f" ({compact(c.volume_7d)} over 7 days)" if c.volume_7d else ""
    if c.swaps_1d:
        ps.append(f"In the last 24 hours it was swapped {c.swaps_1d:,} time"
                  f"{'' if c.swaps_1d == 1 else 's'} for {compact(c.volume_1d)}{week}.")
    elif week:
        ps.append(f"Nobody swapped it in the last 24 hours{week}.")
    if c.pool_count:
        s = (f"{compact(c.tvl)} is locked in its {c.pool_count} pool"
             f"{'' if c.pool_count == 1 else 's'} on {e(_and(c.venues))}")
        ps.append(s + (", the deepest:" if len(c.pools) > 1 else ":"))

    out = [f'<section id="adx-about" data-id="{c.id}" class="card coin-about">',
           f'<h2 class="card-title">About {label}</h2>']
    out += [f"<p>{p}</p>" for p in ps]
    if c.pools:
        out.append("<ul>" + "".join(
            f"<li>{e(p.pair)} on {e(p.venue)}: {compact(p.usd)}</li>" for p in c.pools) + "</ul>")
    money = []
    if c.market_cap:
        money.append(f"market cap {compact(c.market_cap)}")
    if c.fdv and c.id != ALGO:
        money.append(f"fully diluted {compact(c.fdv)}")
    if c.circulating is not None and c.id != ALGO:
        money.append(f"{compact(c.circulating, '')} {label} circulating "
                     f"of {compact(c.supply, '')} in all")
    if money:
        s = _and(money)
        out.append(f"<p>{s[0].upper()}{s[1:]}.</p>")
    out.append('<p class="muted">A price here is the mid of the coin\'s deepest pool after each '
               "block, read from Algorand mainnet; this summary is rebuilt every minute, the "
               "chart and the trades above move live.</p>")
    out.append("</section>")
    return "".join(out)


# -- the page ------------------------------------------------------------------

_HEAD_TAGS = {
    "title": r"<title>[^<]*</title>",
    "description": r'<meta name="description" content="[^"]*"\s*/?>',
    "og:title": r'<meta property="og:title" content="[^"]*"\s*/?>',
    "og:description": r'<meta property="og:description" content="[^"]*"\s*/?>',
    "twitter:title": r'<meta name="twitter:title" content="[^"]*"\s*/?>',
    "twitter:description": r'<meta name="twitter:description" content="[^"]*"\s*/?>',
}


def _ld(obj) -> str:
    """JSON-LD that can't close its own <script>."""
    text = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    return (text.replace("<", "\\u003c").replace(">", "\\u003e")
            .replace("&", "\\u0026"))


def coin_page(template: str, site: str, coin: Coin | None, now: int) -> str:
    """The exported coin.html made `coin`'s: its head, and its About block
    before </body>. No coin (an unknown or missing id): the page as
    exported, noindex. `site` is the site's URL, without a trailing slash."""
    head, sep, body = template.partition("</head>")
    if not sep:
        return template
    e = lambda s: html.escape(s, quote=True)   # noqa: E731
    extra = []
    if coin is None:
        extra.append('<meta name="robots" content="noindex"/>')
    else:
        url = f"{site}/coin?id={coin.id}"
        t, d = title(coin), description(coin)
        values = {"title": f"<title>{e(t)}</title>",
                  "description": f'<meta name="description" content="{e(d)}"/>',
                  "og:title": f'<meta property="og:title" content="{e(t)}"/>',
                  "og:description": f'<meta property="og:description" content="{e(d)}"/>',
                  "twitter:title": f'<meta name="twitter:title" content="{e(t)}"/>',
                  "twitter:description": f'<meta name="twitter:description" content="{e(d)}"/>'}
        for key, pattern in _HEAD_TAGS.items():
            head = re.sub(pattern, lambda _m, v=values[key]: v, head, count=1)
        extra.append(f'<link rel="canonical" href="{e(url)}"/>')
        extra.append(f'<meta property="og:url" content="{e(url)}"/>')
        if not coin.indexable:
            extra.append('<meta name="robots" content="noindex"/>')
        ld = {"@context": "https://schema.org", "@graph": [
            {"@type": "WebPage", "@id": url, "url": url, "name": t, "description": d,
             "dateModified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
             "isPartOf": {"@type": "WebSite", "@id": f"{site}/#website", "name": "AlgoAlgo",
                          "url": f"{site}/"},
             "about": {"@type": "Thing", "name": coin.name or coin.label,
                       **({"alternateName": coin.ticker} if coin.ticker else {}),
                       "identifier": "ALGO" if coin.id == ALGO else f"ASA {coin.id}"}},
            {"@type": "BreadcrumbList", "itemListElement": [
                {"@type": "ListItem", "position": 1, "name": "AlgoAlgo", "item": f"{site}/"},
                {"@type": "ListItem", "position": 2, "name": "Every Algorand asset",
                 "item": f"{site}/assets"},
                {"@type": "ListItem", "position": 3, "name": coin.label, "item": url}]},
        ]}
        extra.append(f'<script type="application/ld+json">{_ld(ld)}</script>')
    head += "".join(extra)
    if coin is not None:
        i = body.rfind("</body>")
        if i >= 0:
            body = body[:i] + about_html(coin, now) + body[i:]
    return head + sep + body


def sitemap(site: str, coins: list[int], today: str) -> str:
    """The home page, /assets, then each coin's page (by rank)."""
    locs = [f"{site}/", f"{site}/assets"] + [f"{site}/coin?id={i}" for i in coins]
    urls = "".join(f"<url><loc>{html.escape(u)}</loc><lastmod>{today}</lastmod></url>"
                   for u in locs)
    return ('<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">{urls}</urlset>\n')


def indexed_coins(rows: dict[int, Row], ing) -> list[int]:
    listed = listed_names(rows, ing.assets)
    ranked = sorted(rows.values(), key=lambda r: r.rank)
    return [r.id for r in ranked if describe(r, ing, listed).indexable]


# -- the exported files ------------------------------------------------------

class SiteFiles:
    """coin.html and the site's URL, from the export in `root`; read again
    when the file under the path changes (a new release behind the symlink)."""

    def __init__(self, root: Path | None, url: str = ""):
        self.root = root
        self._url = url.rstrip("/")
        self._files: dict[str, tuple[tuple, str]] = {}

    def _read(self, name: str) -> tuple[tuple, str] | None:
        if self.root is None:
            return None
        path = self.root / name
        try:
            st = os.stat(path)
            key = (st.st_ino, st.st_mtime_ns, st.st_size)
            hit = self._files.get(name)
            if hit is not None and hit[0] == key:
                return hit
            hit = (key, path.read_text(encoding="utf-8"))
        except OSError:
            return None
        self._files[name] = hit
        return hit

    def coin(self) -> tuple[tuple, str] | None:
        """(a key that changes with the file, coin.html), or None."""
        return self._read("coin.html")

    def url(self) -> str | None:
        if self._url:
            return self._url
        hit = self._read("robots.txt")
        m = hit and re.search(r"^Sitemap:\s*(https?://[^/\s]+)/sitemap\.xml\s*$", hit[1], re.M)
        return m.group(1) if m else None
