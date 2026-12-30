"""The pages for crawlers (adx.api.seo): a coin's page is the exported
coin.html with that coin's head and About block, look-alikes and dust are
noindex, the sitemap lists the rest; on the small market of test_compat."""

from dataclasses import replace
import json
import re

import httpx

from adx.api import seo
from adx.api.app import create_app
from adx.db.store import Busy
from adx.decode.swap import (PROTOCOL_PACT, PROTOCOL_STAMM_V2, PROTOCOL_TINYMAN_V1_1,
                             PROTOCOL_TINYMAN_V2)
from adx.market.assets import ALGO, USDC
from adx.market.lookalike import skeletons
from adx.market.pools import Pool
from tests.test_compat import T0, X, Y, FakeStore, addr, market, settings

Z = 1_000_003            # an unlisted coin that takes X's ticker
SITE = "https://dex.example"

# The parts of an exported coin.html the server edits, and a script that
# names the same tags (the page's RSC payload), which it must not touch.
TEMPLATE = (
    '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/>'
    "<title>AlgoAlgo: Algorand DEX, live</title>"
    '<meta name="description" content="Every swap on Algorand&#x27;s DEXes"/>'
    '<meta property="og:title" content="AlgoAlgo: Algorand DEX, live"/>'
    '<meta property="og:description" content="Every swap"/>'
    '<meta name="twitter:title" content="AlgoAlgo: Algorand DEX, live"/>'
    '<meta name="twitter:description" content="Every swap"/>'
    '</head><body><div class="app"></div>'
    '<script>self.__next_f.push([1,"{\\"name\\":\\"description\\",\\"content\\":\\"x\\"}'
    '<title>"])</script></body></html>')


def site_dir(tmp_path, template: str = TEMPLATE):
    (tmp_path / "coin.html").write_text(template, encoding="utf-8")
    (tmp_path / "robots.txt").write_text(
        f"User-Agent: *\nAllow: /\n\nSitemap: {SITE}/sitemap.xml\n", encoding="utf-8")
    return tmp_path


def deep_market():
    """test_compat's market, X on Tinyman's list with a deep Pact pool too
    (TVL $4,800), and Z: unlisted, as deep, ticker "X-X"."""
    ing = market()
    ing.assets.load_rows([{"id": Z, "ticker": "X-X", "name": "Fake", "decimals": 6,
                           "total": 10**12}])
    ing.assets.get(X).listed = True
    ing.pools.add(Pool(addr(4), PROTOCOL_PACT, 3, X, ALGO, 5_000 * 10**6, 10_000 * 10**6, 10, T0))
    ing.pools.add(Pool(addr(5), PROTOCOL_PACT, 4, Z, ALGO, 5_000 * 10**6, 10_000 * 10**6, 10, T0))
    ing.prices.refresh()
    return ing


async def get(ing, tmp_path, *paths, **kw):
    app = create_app(settings(site_dir=site_dir(tmp_path), **kw))
    app.state.ingest = ing
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        return [await c.get(p) for p in paths]


def head_of(text: str) -> str:
    return text.partition("</head>")[0]


async def test_a_coins_page_is_the_export_with_its_head_and_numbers(tmp_path):
    [r] = await get(deep_market(), tmp_path, f"/coin?id={X}&q=btc")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-cache"
    head, body = r.text.split("</head>")
    title = "Ex (XX) price: live chart and swaps on Algorand · AlgoAlgo"
    assert f"<title>{title}</title>" in head
    assert f'<meta property="og:title" content="{title}"/>' in head
    assert f'<meta name="twitter:title" content="{title}"/>' in head
    desc = ("XX on Algorand: $0.4000, 0.0% in 24h, $10.00 traded in 24h, TVL $4.8k on Pact "
            "and Tinyman. Live chart and every swap as it lands. Free, no sign-up.")
    assert f'<meta name="description" content="{desc}"/>' in head
    # One of each: replaced, not added beside the old.
    assert head.count("<title>") == 1 and head.count('name="description"') == 1
    # Canonical: the coin, not the pair the link named.
    assert f'<link rel="canonical" href="{SITE}/coin?id={X}"/>' in head
    assert "noindex" not in head
    ld = json.loads(re.search(r'<script type="application/ld\+json">(.*?)</script>', head)[1])
    page, crumbs = ld["@graph"]
    assert page["url"] == f"{SITE}/coin?id={X}" and page["about"]["identifier"] == f"ASA {X}"
    assert [i["item"] for i in crumbs["itemListElement"]] == [
        f"{SITE}/", f"{SITE}/assets", f"{SITE}/coin?id={X}"]

    # The RSC payload is as exported; the About block comes last in <body>.
    assert '\\"name\\":\\"description\\",\\"content\\":\\"x\\"}<title>"])</script>' in body
    about = body[body.index('<section id="adx-about"'):]
    assert about.endswith("</section></body></html>")
    assert f'data-id="{X}"' in about
    text = re.sub(r"<[^>]+>", " ", about)
    for words in (f"Ex (XX) is Algorand Standard Asset {X}, on Tinyman's verified list.",
                  "it trades at $0.4000 (2.00 ALGO) on Algorand's DEXes: +11.1% in the last "
                  "hour, 0.0% in 24 hours and +100.0% in 7 days.",
                  "swapped 5 times for $10.00 ($18.00 over 7 days).",
                  "$4.8k is locked in its 2 pools on Pact and Tinyman, the deepest:",
                  "XX/ALGO on Pact: $4k", "XX/ALGO on Tinyman: $800.00",
                  # FDV: 2e9 ALGO on 24k ALGO of TVL, past the cap: not said.
                  "Market cap $400k and 1M XX circulating of 1B in all."):
        assert words in " ".join(text.split()), words


async def test_dust_lookalikes_and_unknown_ids_are_noindex(tmp_path):
    ing = deep_market()
    ing.assets.get(Y).name = '<b>"Why"</b>'
    y, z, unknown, none, junk = await get(ing, tmp_path, f"/coin?id={Y}", f"/coin?id={Z}",
                                          "/coin?id=99", "/coin", "/coin.html?id=1e9")
    noindex = '<meta name="robots" content="noindex"/>'
    # Y: $0.2 a coin on $80 of TVL, not listed: its page, unindexed, warned.
    assert noindex in head_of(y.text) and "<b>" not in y.text
    words = " ".join(re.sub(r"<[^>]+>", " ", y.text).split())
    assert f"&lt;b&gt;&quot;Why&quot;&lt;/b&gt; (YY) is Algorand Standard Asset {Y}." in words
    assert "not on Tinyman's verified list" in words
    # Z: as deep as X, but X's ticker.
    assert noindex in head_of(z.text) and 'id="adx-about"' in z.text
    # No coin: the page as exported, noindex.
    for r in (unknown, none, junk):
        assert r.status_code == 200
        assert r.text == TEMPLATE.replace("</head>", noindex + "</head>")


async def test_the_sitemap_lists_home_assets_and_the_coins_worth_indexing(tmp_path):
    [r] = await get(deep_market(), tmp_path, "/sitemap.xml")
    assert r.status_code == 200 and r.headers["content-type"] == "application/xml"
    locs = re.findall(r"<loc>([^<]+)</loc>", r.text)
    # By rank (TVL): ALGO, USDC, X. Not Y (dust) nor Z (X's ticker, unlisted).
    assert locs == [f"{SITE}/", f"{SITE}/assets", f"{SITE}/coin?id={ALGO}",
                    f"{SITE}/coin?id={USDC}", f"{SITE}/coin?id={X}"]
    assert r.text.count("<lastmod>") == len(locs)


async def test_the_site_url_setting_wins_over_robots_txt(tmp_path):
    [r] = await get(deep_market(), tmp_path, "/sitemap.xml", site_url="https://other.example/")
    assert "<loc>https://other.example/</loc>" in r.text


async def test_without_the_sites_files_or_the_table_the_page_is_unavailable(tmp_path):
    app = create_app(settings())
    app.state.ingest = market()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        assert (await c.get(f"/coin?id={X}")).status_code == 503
        assert (await c.get("/sitemap.xml")).status_code == 503

    class BusyStore(FakeStore):
        async def window_stats(self, now):
            raise Busy()

    ing = market()
    ing.store = BusyStore()
    [r] = await get(ing, tmp_path, f"/coin?id={X}")
    # The page as exported, so a person gets it; 503, so a crawler comes back.
    assert (r.status_code, r.text, r.headers["retry-after"]) == (503, TEMPLATE, "30")


def test_a_new_release_is_read_again(tmp_path):
    files = seo.SiteFiles(site_dir(tmp_path))
    key, text = files.coin()
    assert text == TEMPLATE and files.url() == SITE
    (tmp_path / "coin.html").write_text(TEMPLATE + "<!-- v2 -->", encoding="utf-8")
    key2, text2 = files.coin()
    assert key2 != key and text2.endswith("<!-- v2 -->")
    assert seo.SiteFiles(None).coin() is None and seo.SiteFiles(None).url() is None
    assert seo.SiteFiles(tmp_path / "missing").coin() is None


def test_numbers_in_words():
    assert [seo.price(x) for x in (43210.554, 1.5, 0.8123456, 0.0000123456, 0, -1)] == [
        "$43,210.55", "$1.50", "$0.8123", "$0.00001235", "—", "—"]
    assert seo.price(12.346, "ALGO") == "12.35 ALGO"
    assert [seo.compact(x) for x in (1.21e6, 45_234, 1000, 812.4, 0)] == [
        "$1.21M", "$45.2k", "$1k", "$812.40", "$0"]
    assert [seo.compact(x, "") for x in (21e6, 25.5, 0.1234567)] == ["21M", "25.5", "0.1235"]
    assert [seo.change(1.1, 1.0), seo.change(0.9, 1.0), seo.change(1.0004, 1.0),
            seo.change(1.0, None), seo.change(None, 1.0)] == ["+10.0%", "-10.0%", "0.0%",
                                                              None, None]
    assert [seo.parse_coin_id(s) for s in ("386192725", "0", "", None, "1e9", "-1",
                                           "9007199254740993")] == [386192725, 0, None, None,
                                                                   None, None, None]


def test_json_ld_cant_close_its_script():
    assert seo._ld({"name": "</script><script>alert(1)</script>&"}) == (
        '{"name":"\\u003c/script\\u003e\\u003cscript\\u003ealert(1)\\u003c/script\\u003e'
        '\\u0026"}')


async def test_head_requests_cost_a_visitor_nothing(tmp_path):
    app = create_app(replace(settings(site_dir=site_dir(tmp_path)), http_per_minute=1, http_burst=2))
    app.state.ingest = deep_market()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://t") as c:
        assert {(await c.head(f"/coin?id={X}")).status_code for _ in range(20)} == {405}
        got = [(await c.get(f"/coin?id={X}")).status_code for _ in range(3)]
        assert got == [200, 200, 429]


async def test_the_about_block_alone_is_the_one_the_page_carries(tmp_path):
    page, about, none = await get(deep_market(), tmp_path, f"/coin?id={X}",
                                  f"/v1/assets/{X}/about", "/v1/assets/4242/about")
    assert about.status_code == 200 and about.json()["asset"] == X
    html = about.json()["html"]
    assert html.startswith(f'<section id="adx-about" data-id="{X}"')
    assert html.endswith("</section>") and html in page.text
    assert none.status_code == 404


async def test_the_key_numbers_and_where_it_trades_deepest(tmp_path):
    ing = deep_market()
    [r] = await get(ing, tmp_path, f"/v1/assets/{X}/about")
    n = r.json()["numbers"]
    assert n["trade"] == {"dex": "pact", "with": ALGO}
    assert n["p"] > 0 and n["tvl"] > 4_000 and n["v_1d"] >= 0
    assert set(n) == {"p", "then_1d", "v_1d", "tvl", "mc", "created", "listed", "lookalike",
                      "trade"}
    assert n["listed"] is True
    # Deeper pools on the DEXes without a link change nothing.
    for i, proto in ((6, PROTOCOL_STAMM_V2), (7, PROTOCOL_TINYMAN_V1_1)):
        ing.pools.add(Pool(addr(i), proto, i, X, ALGO, 50_000 * 10**6, 100_000 * 10**6, 10, T0))
    ing.prices.refresh()
    assert seo.trade_at(X, ing) == {"dex": "pact", "with": ALGO}
    # In no linked pool: no link.
    for p in [p for p in ing.pools.of(Z)]:
        p.protocol_id = PROTOCOL_STAMM_V2
    assert seo.trade_at(Z, ing) is None


async def test_the_trade_link_prefers_a_pool_with_algo_or_usdc():
    """A deeper pool with a coin few hold doesn't win, unless the ALGO one is
    tiny beside it."""
    ing = deep_market()                      # X/ALGO on Pact: 20k ALGO
    # Z well priced: a pool counts no deeper than the price of what it holds.
    ing.pools.add(Pool(addr(9), PROTOCOL_PACT, 9, Z, ALGO, 200_000 * 10**6, 400_000 * 10**6, 10, T0))
    odd = Pool(addr(8), PROTOCOL_TINYMAN_V2, 8, X, Z, 40_000 * 10**6, 40_000 * 10**6, 10, T0)
    ing.pools.add(odd)
    ing.prices.refresh()
    share = seo.pool_value_algo(next(p for p in ing.pools.of(X) if p.protocol_id == PROTOCOL_PACT),
                                ing.prices) / seo.pool_value_algo(odd, ing.prices)
    assert seo.TRADE_WITH_SHARE < share < 1
    assert seo.trade_at(X, ing) == {"dex": "pact", "with": ALGO}
    odd.reserve_a = odd.reserve_b = 80_000 * 10**6
    ing.prices.refresh()
    assert seo.trade_at(X, ing) == {"dex": "tinyman", "with": Z}


async def test_a_look_alike_gets_no_trade_link_and_says_what_it_is(tmp_path):
    ing = deep_market()
    z = ing.assets.get(Z)
    for ticker in ("X-X", "\u0425\u0425", "ＸＸ", "x\u200bx 🚀"):      # Cyrillic, full-width, padded
        z.ticker = ticker
        page, about, sitemap = await get(ing, tmp_path, f"/coin?id={Z}", f"/v1/assets/{Z}/about",
                                         "/sitemap.xml")
        n = about.json()["numbers"]
        assert (n["lookalike"], n["listed"], n["trade"]) == (True, False, None), ticker
        assert f"Not the verified coin of that name, asset id {Z}." in head_of(page.text)
        assert "noindex" in head_of(page.text) and f"id={Z}<" not in sitemap.text
        assert "is not that coin: check the id" in about.json()["html"]


async def test_an_unlisted_coin_of_its_own_name_is_only_unverified(tmp_path):
    ing = deep_market()
    ing.assets.get(Z).ticker = "ZED"
    page, about, sitemap = await get(ing, tmp_path, f"/coin?id={Z}", f"/v1/assets/{Z}/about",
                                     "/sitemap.xml")
    n = about.json()["numbers"]
    assert (n["lookalike"], n["trade"]) == (False, {"dex": "pact", "with": ALGO})
    assert f'content="Unverified, asset id {Z}. ZED on Algorand' in head_of(page.text)
    assert "noindex" not in head_of(page.text) and f"id={Z}<" in sitemap.text


def test_names_that_read_the_same():
    def same(a, b):
        return bool(skeletons(a) & skeletons(b))

    for fake in ("USD\u0421", "ＵＳＤＣ", "U$DC", "$USDC", "USDC\U0001F680", "ÚSDC", "US\u200bDC",
                 "\u202eUSDC", "\ua4f4\ua4e2\ua4d3\ua4da", "usdc.", "\U0001d414\U0001d412DC"):
        assert same("USDC", fake), ascii(fake)
    assert same("ALGO", "A1G0") and same("ALGO", "\u13aaLGO") and same("goBTC", "g\u043eBTC")
    assert same("mALGO", "rnALGO") and same("US\u20ae", "USDT") is False and same("US\u20ae", "UST")
    for other in ("USD", "USDC2", "goUSD", "USDt", "", None, "🚀"):
        assert not same("USDC", other), other
