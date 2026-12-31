"""The API: the live feed for the page and candles, and under
ADX_COMPAT_PREFIX (/api) a drop-in for Vestige's v4 API (adx.api.compat).

    GET  /v1/health                  where ingest is, vs the tip
    GET  /health                     that, plus sockets, uptime, the source's budget
                                     (not proxied by the site: on the box only)
    GET  /v1/live/snapshot           the page's whole state (last hour)
    WS   /v1/live                    a snapshot, then one event per block, and names
                                     for addresses as NFD lookups answer
                                     (adx.market.names); the page says hello, what it
                                     watches and likes (adx.social), and chats
                                     (adx.chat: one room, its last messages with hello)
    GET  /v1/assets/{id}/swaps       its latest swaps, with assets' and traders' names
    GET  /v1/assets/{id}/about       its About block, as its page carries it (adx.api.seo)
    GET  /v1/assets/{id}/candles     OHLC + volume, in USD or ALGO (needs the database)
    GET  /v1/assets/window           the pond's day and week (needs the database)
    GET  /v1/assets/table            every asset in a known pool: prices, changes, volume,
                                     TVL, market cap, FDV (the table page)
    GET  /v1/assets/sparks           the table's week lines (needs the database)
    GET  /v1/social/stats            people here now, visitors and humans a day,
                                     most watched and liked, donations
    GET  /coin?id=N                  the exported coin page with that coin's head and
                                     numbers, for crawlers (adx.api.seo; ADX_SITE_DIR)
    GET  /sitemap.xml                the home page, /assets and the coins worth indexing
"""

import asyncio
import ipaddress
import json
import logging
import time
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from algosdk import encoding
from fastapi import (FastAPI, HTTPException, Path, Query, Request, WebSocket,
                     WebSocketDisconnect)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from starlette.requests import HTTPConnection

from adx.api import seo
from adx.api.compat import (SPARK_STEP, Compat, compat_router, spark_grid, spark_view,
                            table_view)
from adx.api.gate import ClientGate, SnapshotCache, TokenBuckets, TTLCache, ip_key
from adx.api.wsguard import GuardedWebSocket
from adx.chain.algod import Algod, Usage
from adx.config import Settings
from adx.db.store import CANDLES, Busy, Store
from adx.decode.swap import PROTOCOL_NAMES
from adx.ingest import Ingest
from adx.market.enrich import Enricher
from adx.market.live import window_view
from adx.market.pairs import read_pair
from adx.chat import Chat, PgChatStore, SqliteChatStore, Tickers
from adx.social import Abuse, PgSocialStore, Social, SqliteSocialStore

log = logging.getLogger(__name__)

INTERVALS = {"1m": 60, "5m": 300, "1h": 3600, "1d": 86400}
MAX_CANDLES = 1000
MAX_TS = 4_102_444_800   # 2100-01-01: candle times past it are a typo (or a probe)
# The largest WebSocket message the server reads, after inflating (uvicorn's
# default is 16 MiB, held until the last fragment arrives). The page's are
# under 100 bytes, a chat line under ~1.8 KB; adx.social closes on anything
# over 2,048 characters.
WS_MAX_BYTES = 4096
# Seconds a send to a page may take before its socket is dropped.
SEND_TIMEOUT = 20.0
# The pages served for crawlers (adx.api.seo), paced like /v1.
SEO_PATHS = ("/coin", "/coin.html", "/sitemap.xml")


def interval_seconds(interval: str) -> int:
    """"1m", "5m", "1h", "1d", or the same in seconds ("300")."""
    secs = INTERVALS.get(interval)
    if (secs is None and interval.isascii() and interval.isdigit()
            and int(interval) in CANDLES):
        secs = int(interval)
    if secs is None:
        raise HTTPException(400, f"interval must be one of {', '.join(INTERVALS)} "
                                 f"(or {', '.join(map(str, CANDLES))} seconds)")
    return secs


def swap_row(assets, is_bot, asset: int, r: dict) -> dict:
    """A stored swap as the coin page shows it: bought or sold, how much of
    the coin, for how much of what, in units (not base units)."""
    def units(aid: int, amount) -> float:
        a = assets.get(aid)
        return int(amount) / 10 ** (a.decimals if a else 0)

    buy = r["asset_out"] == asset
    other = r["asset_in"] if buy else r["asset_out"]
    return {
        "ts": int(r["ts"].timestamp()),
        "r": r["round"],
        "id": r["txn_offset"],
        "group": r["grp"],
        "venue": PROTOCOL_NAMES.get(r["protocol_id"], "?"),
        "pool": r["pool"],
        "trader": r["trader"],
        "bot": is_bot(r["trader"]),
        "via": r["via_app"],
        "side": "buy" if buy else "sell",
        "amount": units(asset, r["amount_out"] if buy else r["amount_in"]),
        "other": [other, units(other, r["amount_in"] if buy else r["amount_out"])],
        "usd": round(r["usd"], 2) if r["usd"] is not None else None,
    }


def _json(obj) -> Response:
    return Response(json.dumps(obj, separators=(",", ":")), media_type="application/json")


def donation_address(addr: str) -> str:
    """ADX_DONATION_ADDRESS if it's a valid Algorand address (58 characters,
    checksum included), else "" with an error logged: a typo must not show
    a QR code that sends people's ALGO nowhere."""
    if addr and not encoding.is_valid_address(addr):
        log.error("ADX_DONATION_ADDRESS is not a valid Algorand address: donations are off")
        return ""
    return addr


def _in(ip: str, nets) -> bool:
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    return any(a in n for n in nets)


def _log_death(task: asyncio.Task) -> None:
    """A background task that ends on its own, logged when it happens (at
    shutdown its exception used to be swallowed unseen). For ingest,
    /v1/health then goes stale (Ingest.status)."""
    if task.cancelled():
        return
    e = task.exception()
    if e is not None:
        log.error("background task %s died", task.get_name(), exc_info=e)
    else:
        log.error("background task %s ended", task.get_name())


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        algod = Algod(settings.algod_url, settings.algod_token, usage=Usage(
            settings.daily_requests, int(settings.daily_gb * 1e9)), max_rate=settings.max_rate,
            fallback=(Algod(settings.fallback_algod_url, settings.fallback_algod_token,
                            max_rate=settings.fallback_max_rate)
                      if settings.fallback_algod_url else None))
        store = await Store.open(settings.dsn) if settings.dsn else None
        donate = donation_address(settings.donation_address)
        ingest = Ingest(algod, settings.data_dir, settings.warm_start_seconds,
                        settings.fetch_concurrency, store, settings.max_catchup_rounds,
                        donate, nfd_names=settings.nfd_names)
        social_store = (PgSocialStore(store._pool, store.read) if store is not None
                        else SqliteSocialStore(settings.data_dir / "social.sqlite3"))
        social = Social(social_store, donate,
                        known_asset=lambda a: ingest.assets.get(a) is not None,
                        publish=ingest.hub.publish)
        await social.load()
        ingest.social = social
        app.state.ingest = ingest
        app.state.social = social
        tasks = [asyncio.create_task(ingest.run(), name="ingest"),
                 asyncio.create_task(ingest.names.run(ingest.hub.publish), name="names")]
        chat_store = None
        app.state.chat = None
        if settings.chat:
            chat_store = (PgChatStore(store._pool) if store is not None
                          else SqliteChatStore(settings.data_dir / "chat.sqlite3"))

            def depth(a: int) -> float:
                p = ingest.prices.price(a)
                return p.depth_algo if p is not None else 0.0
            chat = Chat(chat_store, publish=ingest.hub.publish,
                        resolve=Tickers(ingest.assets.tickers, depth).resolve,
                        admin_key=settings.chat_admin_key, vouched=ingest.assets.vouched)
            await chat.load()
            social.chat = app.state.chat = chat
            tasks.append(asyncio.create_task(chat.run(), name="chat"))
        # The compatible API's background reads: their own clients, so their
        # own daily caps (the follower's budget is untouched).
        enrich_clients = []
        app.state.enricher = None
        if store is not None and settings.enrich and settings.compat_prefix:
            cap = settings.enrich_daily_requests
            enrich_clients = [Algod(settings.algod_url, settings.algod_token, usage=Usage(cap)),
                              Algod(settings.indexer_url, settings.indexer_token,
                                    usage=Usage(cap))]
            app.state.enricher = Enricher(store, *enrich_clients, follower=ingest)
            tasks.append(asyncio.create_task(app.state.enricher.run(), name="enrich"))
        for task in tasks:
            task.add_done_callback(_log_death)
        try:
            yield
        finally:
            for task in tasks:
                task.cancel()
            for task in tasks:
                try:
                    await task
                except (asyncio.CancelledError, Exception):
                    pass
            ingest.assets.save()
            await ingest.names.close()
            await social_store.close()
            if chat_store is not None:
                await chat_store.close()
            await algod.close()
            for client in enrich_clients:
                await client.close()
            if store is not None:
                await store.close()

    app = FastAPI(title="AlgoAlgo", lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.add_middleware(
        CORSMiddleware, allow_origins=list(settings.cors_origins),
        allow_methods=["GET"], allow_headers=["*"],
    )

    gate = ClientGate(settings.max_clients, settings.max_clients_per_ip,
                      settings.connects_per_minute, settings.connect_burst)
    snap = SnapshotCache(lambda: app.state.ingest.snapshot(), lambda: app.state.ingest.round)
    http_pace = TokenBuckets(settings.http_per_minute, settings.http_burst)
    candle_cache = TTLCache(5.0, max_bytes=16 << 20)   # candles move once a block (~3 s)
    stats_cache = TTLCache(60.0, 16)
    swaps_cache = TTLCache(3.0, max_bytes=8 << 20)     # a coin page asks again every ~15 s
    window_cache = TTLCache(60.0, 1)                   # one for everyone, a minute old at most
    window_lock = asyncio.Lock()
    table_out: dict = {"builds": -1, "response": None}  # the last table's, per build
    spark_cache = TTLCache(300.0, 1)                   # a week of 4-hour closes: 5 minutes
    spark_lock = asyncio.Lock()
    proxies = [ipaddress.ip_network(n, strict=False) for n in settings.trusted_proxies]

    def client_ip(conn: HTTPConnection) -> str:
        """The caps' key for a request or socket (`ip_key`): behind the
        site's proxy, the last X-Forwarded-For hop, which the proxy wrote.
        With ADX_TRUSTED_PROXIES set, only those peers are believed."""
        peer = conn.client.host if conn.client else "?"
        if settings.trust_proxy and (not proxies or _in(peer, proxies)):
            fwd = conn.headers.get("x-forwarded-for", "")
            if fwd:
                peer = fwd.split(",")[-1].strip()
        return ip_key(peer)

    compat = settings.compat_prefix + "/" if settings.compat_prefix else None
    compat_pace = TokenBuckets(settings.http_per_minute, settings.http_burst)

    @app.middleware("http")
    async def pace(request: Request, call_next):
        """Each IP's requests to /v1 and the crawlers' pages, and apart from
        those to the compatible API, paced: a burst, then a steady rate.
        HEAD is free: no route here answers it (405, no work done), and the
        pages' links used to send one per coin in view, which spent a
        visitor's allowance before their chart was asked for."""
        path = request.url.path
        bucket = (http_pace if path.startswith("/v1/") or path in SEO_PATHS
                  else compat_pace if compat and path.startswith(compat) else None)
        if request.method == "HEAD":
            bucket = None
        if bucket is not None and not bucket.take(client_ip(request)):
            return Response('{"detail":"too many requests"}', status_code=429,
                            media_type="application/json", headers={"Retry-After": "5"})
        return await call_next(request)

    @app.middleware("http")
    async def compat_cors(request: Request, call_next):
        """The compatible API answers any page, as Vestige's did (no
        credentials: nothing there is per user). Outermost, so a 429 or a
        preflight gets the headers too."""
        if not compat or not request.url.path.startswith(compat):
            return await call_next(request)
        if request.method == "OPTIONS":
            return Response(status_code=204, headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST",
                "Access-Control-Allow-Headers": request.headers.get(
                    "access-control-request-headers", "*")[:200],
                "Access-Control-Max-Age": "86400"})
        response = await call_next(request)
        response.headers["Access-Control-Allow-Origin"] = "*"
        if "access-control-allow-credentials" in response.headers:
            del response.headers["access-control-allow-credentials"]
        return response

    # The asset table, shared by the compatible API and the page's own.
    table_state = Compat()
    table_state.algo_money = lambda: (app.state.enricher.algo_money
                                      if getattr(app.state, "enricher", None) else None)
    if compat:
        app.include_router(compat_router(table_state), prefix=settings.compat_prefix)

    @app.get("/v1/health")
    async def public_health():
        ing: Ingest = app.state.ingest
        return ing.status()

    @app.get("/health")
    async def health():
        """The whole picture, outside /v1 so the site's proxy doesn't serve
        it: on the box, or through a tunnel."""
        ing: Ingest = app.state.ingest
        behind = None
        if ing.store is not None:
            try:
                behind = await ing.store.candles_behind()
            except Busy:
                pass
        return {
            **ing.status(),
            "candles_behind": behind,       # seconds; past an hour, see Store.candles_behind
            "blocks": ing.blocks_done,
            "clients": len(ing.hub),
            "sockets_refused": gate.refused,
            "sockets_throttled": gate.throttled,
            "sockets_cut": GuardedWebSocket.cut,   # sent too much (adx.api.wsguard)
            "snapshot_builds": snap.builds,
            "online": app.state.social.online(),
            "chat": app.state.chat.stats() if app.state.chat is not None else None,
            "uptime": int(time.time() - ing.started),
            "algo_usd": ing.prices.algo_usd,
            "db": ing.store is not None,
            "history": ing.source,          # "database" (rebuilt) or "chain" (replayed)
            "resumed_from": ing.resumed_from,
            # Rounds that kept failing on their own contents (adx.ingest.BAD_ROUND):
            # anything here wants a look at the log.
            "left_out": {"rounds": ing.skipped, "last": list(ing.last_skipped)},
            "source_today": ing.algod.usage.public(),
            "fallback": ({"active": ing.algod.on_fallback, **ing.algod.fallback.usage.public()}
                         if ing.algod.fallback is not None else None),
            "names": ing.names.stats(),
            "enrich": (app.state.enricher.stats()
                       if getattr(app.state, "enricher", None) else None),
        }

    @app.get("/v1/live/snapshot")
    async def snapshot():
        return Response(snap.text(), media_type="application/json")

    @app.get("/v1/assets/{asset_id}/candles")
    async def candles(asset_id: int = Path(ge=0, lt=2**63), interval: str = "5m",
                      start: int | None = Query(None, ge=0, le=MAX_TS),
                      end: int | None = Query(None, ge=0, le=MAX_TS), denom: str = "usd"):
        """Candles from `start` up to `end` (epoch seconds; default: the last
        300 intervals), at most 1000. Each opens at the previous close.
        `denom`: usd, algo, or another asset's id for the pair (asset in
        that asset: ETH in BTC), adx.market.pairs."""
        ing: Ingest = app.state.ingest
        if ing.store is None:
            raise HTTPException(503, "candles need the database")
        quote = None
        if denom not in ("usd", "algo"):
            if not (denom.isascii() and denom.isdigit() and len(denom) <= 19
                    and int(denom) < 2**63):
                raise HTTPException(400, "denom must be usd, algo or an asset id")
            quote = int(denom)
            if quote == asset_id:
                raise HTTPException(400, "an asset in itself is always 1")
            denom = "algo" if quote == 0 else str(quote)
            if quote == 0:
                quote = None
        secs = interval_seconds(interval)
        key = (asset_id, secs, start, end, denom)
        hit = candle_cache.get(key)
        if hit is not None:
            return hit
        end = int(time.time()) if end is None else end
        start = end - 300 * secs if start is None else start
        if start >= end:
            raise HTTPException(400, "start must be before end")
        if (end - start) // secs > MAX_CANDLES:
            raise HTTPException(400, f"at most {MAX_CANDLES} candles at a time")
        try:
            if quote is None:
                rows = await ing.store.candles(asset_id, secs, start, end, in_algo=denom == "algo")
            else:
                rows = await read_pair(ing.store, asset_id, quote, secs, start, end)
        except Busy:
            raise HTTPException(503, "busy: try again shortly", {"Retry-After": "5"}) from None
        out = _json({"asset": asset_id, "interval": secs, "denom": denom, "candles": rows})
        candle_cache.put(key, out)
        return out

    @app.get("/v1/assets/{asset_id}/swaps")
    async def asset_swaps(asset_id: int = Path(ge=0, lt=2**63),
                          limit: int = Query(50, ge=1, le=100)):
        """The asset's latest swaps, newest first (each pool swap of a route
        is a row), with the other assets' names and the traders' names."""
        ing: Ingest = app.state.ingest
        if ing.store is None:
            raise HTTPException(503, "swaps need the database")
        key = (asset_id, limit)
        hit = swaps_cache.get(key)
        if hit is not None:
            return hit
        try:
            rows = await ing.store.asset_swaps(asset_id, limit)
        except Busy:
            raise HTTPException(503, "busy: try again shortly", {"Retry-After": "5"}) from None
        out_rows = [swap_row(ing.assets, ing.market.is_bot, asset_id, r) for r in rows]
        ids = {asset_id} | {r["other"][0] for r in out_rows}
        meta = {i: a.public() for i in ids if (a := ing.assets.get(i)) is not None}
        names = ing.names.of({r["trader"] for r in out_rows})
        out = _json({"asset": asset_id, "swaps": out_rows, "meta": meta, "names": names})
        swaps_cache.put(key, out)
        return out

    @app.get("/v1/assets/window")
    async def asset_window():
        """The pond's 24h and 1w: the assets with the most volume over the
        last day and week, their closes then and their swaps, volume, buys
        and sells (adx.market.live.window_view). Built at most once a minute,
        one request at a time."""
        ing: Ingest = app.state.ingest
        if ing.store is None:
            raise HTTPException(503, "the day and the week need the database")
        out = window_cache.get(0)
        if out is not None:
            return out
        async with window_lock:
            out = window_cache.get(0)
            if out is None:
                now = int(time.time())
                try:
                    stats = await ing.store.window_stats(now)
                except Busy:
                    raise HTTPException(503, "busy: try again shortly",
                                        {"Retry-After": "5"}) from None
                out = _json(window_view(stats, ing.prices, ing.assets, now))
                window_cache.put(0, out)
        return out

    @app.get("/v1/assets/table")
    async def asset_table():
        """Every asset in a known pool, for the page's table, in USD: price
        now and then (an hour, a day, a week ago), volume and swaps over
        those, TVL, market cap, FDV, supply, rank by TVL
        (adx.api.compat.table_view). The compatible API's table, so built
        at most once a minute."""
        ing: Ingest = app.state.ingest
        try:
            rows = await table_state.assets(ing)
        except Busy:
            raise HTTPException(503, "busy: try again shortly", {"Retry-After": "5"}) from None
        if table_out["builds"] != table_state.builds or table_out["response"] is None:
            table_out["response"] = _json(table_view(rows, ing.prices.algo_usd, ing.assets,
                                                     int(time.time())))
            table_out["builds"] = table_state.builds
        return table_out["response"]

    @app.get("/v1/assets/sparks")
    async def asset_sparks():
        """The table's week lines: each asset that traded in the last week,
        its USD close every 4 hours (adx.api.compat.spark_view). Built at
        most once every 5 minutes, one request at a time."""
        ing: Ingest = app.state.ingest
        if ing.store is None:
            raise HTTPException(503, "the week needs the database")
        out = spark_cache.get(0)
        if out is not None:
            return out
        async with spark_lock:
            out = spark_cache.get(0)
            if out is None:
                now = int(time.time())
                try:
                    rows = await table_state.assets(ing)
                    points = await ing.store.sparks(spark_grid(now), SPARK_STEP)
                except Busy:
                    raise HTTPException(503, "busy: try again shortly",
                                        {"Retry-After": "5"}) from None
                out = _json(spark_view(points, rows, now))
                spark_cache.put(0, out)
        return out

    # The pages for crawlers (adx.api.seo): a coin's page a minute old at
    # most, the sitemap ten.
    site = seo.SiteFiles(settings.site_dir, settings.site_url)
    if settings.site_dir is not None and site.coin() is None:
        log.error("ADX_SITE_DIR has no coin.html: /coin answers 503 (the site's plain file)")
    page_cache = TTLCache(60.0, 1024, max_bytes=16 << 20)
    about_cache = TTLCache(60.0, 1024, max_bytes=4 << 20)
    sitemap_cache = TTLCache(600.0, 1)

    def page(text: str, status: int = 200) -> Response:
        headers = {"Cache-Control": "no-cache"}
        if status == 503:
            headers["Retry-After"] = "30"
        return Response(text, status, headers, media_type="text/html; charset=utf-8")

    def described(rows, ing: Ingest, aid: int | None) -> "seo.Coin | None":
        r = rows.get(aid) if aid is not None else None
        return seo.describe(r, ing, seo.listed_names(rows, ing.assets)) if r is not None else None

    @app.get("/v1/assets/{asset_id}/about")
    async def asset_about(asset_id: int = Path(ge=0, lt=2**63)):
        """The coin page's key numbers (adx.api.seo.numbers) and its About
        block (about_html), for a page opened from another one: a loaded
        page already carries its own. 404: no pool we follow holds the
        asset."""
        out = about_cache.get(asset_id)
        if out is not None:
            return out
        ing: Ingest = app.state.ingest
        try:
            rows = await table_state.assets(ing)
        except Busy:
            raise HTTPException(503, "busy: try again shortly", {"Retry-After": "5"}) from None
        coin = described(rows, ing, asset_id)
        if coin is None:
            raise HTTPException(404, "not in a pool we follow")
        out = _json({"asset": asset_id, "numbers": seo.numbers(coin, rows[asset_id], ing),
                     "html": seo.about_html(coin, int(time.time()))})
        about_cache.put(asset_id, out)
        return out

    @app.get("/coin", include_in_schema=False)
    @app.get("/coin.html", include_in_schema=False)
    async def coin_page(request: Request):
        """The exported coin page, with the coin's title, description,
        canonical link and About block (adx.api.seo.coin_page). While the
        asset table can't be built: the page as exported, 503, so a crawler
        comes back and a person still gets the page."""
        template, url = site.coin(), site.url()
        if template is None or url is None:
            raise HTTPException(503, "the site's files aren't here", {"Retry-After": "30"})
        aid = seo.parse_coin_id(request.query_params.get("id"))
        key = (aid, template[0])
        out = page_cache.get(key)
        if out is not None:
            return out
        ing: Ingest = app.state.ingest
        try:
            rows = await table_state.assets(ing)
        except Busy:
            return page(template[1], 503)
        coin = described(rows, ing, aid)
        out = page(seo.coin_page(template[1], url, coin, int(time.time())))
        if coin is not None:    # made-up ids don't take a known coin's place
            page_cache.put(key, out)
        return out

    @app.get("/sitemap.xml", include_in_schema=False)
    async def sitemap():
        url = site.url()
        if url is None:
            raise HTTPException(503, "no site URL", {"Retry-After": "300"})
        out = sitemap_cache.get(0)
        if out is not None:
            return out
        ing: Ingest = app.state.ingest
        try:
            rows = await table_state.assets(ing)
        except Busy:
            raise HTTPException(503, "busy: try again shortly", {"Retry-After": "30"}) from None
        out = Response(seo.sitemap(url, seo.indexed_coins(rows, ing),
                                   time.strftime("%Y-%m-%d", time.gmtime())),
                       media_type="application/xml")
        sitemap_cache.put(0, out)
        return out

    @app.get("/v1/social/stats")
    async def social_stats(days: int = 30):
        days = max(1, min(days, 366))
        out = stats_cache.get(days)
        if out is None:
            try:
                out = _json(await app.state.social.stats(days))
            except Busy:
                raise HTTPException(503, "busy: try again shortly",
                                    {"Retry-After": "5"}) from None
            stats_cache.put(days, out)
        return out

    def origin_ok(ws: WebSocket) -> bool:
        """No Origin (not a browser: the IP caps still apply), a dev origin,
        or the site itself (the Origin's host is the Host the socket was
        opened to; a browser sets both, a page can't)."""
        origin = ws.headers.get("origin")
        if origin is None or origin in settings.cors_origins:
            return True
        host = ws.headers.get("host", "")
        return bool(host) and urlsplit(origin).netloc == host

    @app.websocket("/v1/live")
    async def live(ws: WebSocket):
        """Out: a snapshot, then every block (and social changes). In: the
        page's hello, watch and like messages, answered on the same queue
        so only one task ever writes to the socket."""
        if not origin_ok(ws):
            # Another website's page: it could enlist its visitors' browsers
            # (each a real IP) to fill the feed or pump likes.
            await ws.close(code=1008)
            return
        ip = client_ip(ws)
        if not gate.admit(ip):
            # Full (this IP's tabs, or the whole feed): refused before the
            # handshake. The page retries with backoff.
            await ws.close(code=1013)
            return
        try:
            await serve_live(ws, ip)
        finally:
            gate.release(ip)

    async def serve_live(ws: WebSocket, ip: str):
        ing: Ingest = app.state.ingest
        social: Social = app.state.social
        await ws.accept()
        q = ing.hub.subscribe()
        conn = social.connect(ip)

        close_code = 1000

        async def send():
            # A page that stops reading would hold its slot (and the
            # message) forever: each send has a deadline.
            await asyncio.wait_for(ws.send_text(snap.text()), SEND_TIMEOUT)
            while True:
                msg = await q.get()
                if msg is None:
                    return  # fell too far behind; the page reconnects
                await asyncio.wait_for(ws.send_text(msg), SEND_TIMEOUT)

        async def receive():
            nonlocal close_code
            while True:
                try:
                    reply = await social.handle(conn, await ws.receive_text())
                except Abuse as e:
                    log.info("closing a socket: %s", e)   # no IP: the README says none is kept
                    close_code = 1008  # policy violation
                    return
                if reply is not None:
                    try:
                        q.put_nowait(json.dumps(reply, separators=(",", ":")))
                    except asyncio.QueueFull:
                        return

        tasks = [asyncio.create_task(send()), asyncio.create_task(receive())]
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t in tasks:
                t.cancel()
            for t in tasks:
                try:
                    await t
                except (asyncio.CancelledError, WebSocketDisconnect, Exception):
                    pass
            social.disconnect(conn)
            ing.hub.unsubscribe(q)
            try:
                await asyncio.wait_for(ws.close(code=close_code), 1)
            except Exception:
                pass

    return app
