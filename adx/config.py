"""Settings from the environment (ADX_*), with dev defaults. A `.env` file
at the repo root fills in any ADX_* variable the environment doesn't set."""

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def load_dotenv(path: Path) -> None:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if key.startswith("ADX_"):
            os.environ.setdefault(key, value)


load_dotenv(ROOT / ".env")


def _env(name: str, default: str) -> str:
    return os.environ.get(f"ADX_{name}", default)


@dataclass(frozen=True)
class Settings:
    # Block source. Nodely's public algod serves blocks with apply data
    # (inner txns, state deltas, logs). Following is steady load: don't point
    # this at a node that something latency-sensitive depends on.
    algod_url: str = field(default_factory=lambda: _env(
        "ALGOD_URL", "https://mainnet-api.4160.nodely.dev"))
    algod_token: str = field(default_factory=lambda: _env("ALGOD_TOKEN", ""))
    # A second algod, asked only while the first is paused (a 403, or a daily
    # cap below): the follower keeps up instead of stopping. Empty: none. Any
    # node on mainnet does, archival or not (what it's asked is at the tip).
    # At most `fallback_max_rate` requests a second (following takes ~0.7).
    fallback_algod_url: str = field(default_factory=lambda: _env("FALLBACK_ALGOD_URL", "").strip())
    fallback_algod_token: str = field(default_factory=lambda: _env(
        "FALLBACK_ALGOD_TOKEN", "").strip())
    fallback_max_rate: float = field(default_factory=lambda: float(_env("FALLBACK_MAX_RATE", "2")))
    # Postgres + TimescaleDB, e.g. postgresql://adx:...@127.0.0.1:5433/adx.
    # Empty: no database; the live state is in memory only.
    dsn: str = field(default_factory=lambda: _env("DSN", ""))
    # Blocks fetched at once while catching up.
    fetch_concurrency: int = field(default_factory=lambda: int(_env(
        "FETCH_CONCURRENCY", "6")))
    # Without a database (or with an empty one), replay this many seconds of
    # blocks at start so the page opens with history (~2.8 s a round).
    warm_start_seconds: int = field(default_factory=lambda: int(_env(
        "WARM_START_SECONDS", "1800")))
    # After a stop, catch up at most this many rounds (a day); past that,
    # restart near the tip and leave the gap to `adx backfill --gaps`.
    max_catchup_rounds: int = field(default_factory=lambda: int(_env(
        "MAX_CATCHUP_ROUNDS", "30857")))
    # Daily caps on what we send the block source (0 = none). Nodely's free
    # tier allows 5 GB or 200k requests a day per IP until 2027-01-01, then
    # 2 GB or 128k, shared by everything on the same IP: following takes
    # ~62k requests and ~2 GB a day. At a cap we pause until 00:00 UTC.
    daily_requests: int = field(default_factory=lambda: int(_env(
        "DAILY_REQUESTS", "90000")))
    daily_gb: float = field(default_factory=lambda: float(_env("DAILY_GB", "2.5")))
    # Requests started per second at most (0: no limit): following takes
    # ~0.7, so this only paces catching up. The source's rate limit is per
    # IP (60/s until 2027-01-01, then 5/s for "bot traffic"), shared by
    # anything else on the same IP.
    max_rate: float = field(default_factory=lambda: float(_env("MAX_RATE", "5")))
    # The asset cache without a database.
    data_dir: Path = field(default_factory=lambda: Path(_env(
        "DATA_DIR", str(ROOT / "data"))))
    api_host: str = field(default_factory=lambda: _env("API_HOST", "127.0.0.1"))
    api_port: int = field(default_factory=lambda: int(_env("API_PORT", "8400")))
    # Where donations go (an Algorand address). Payments to it are shown on
    # the page as they land and counted in the "Support" panel. Empty: the
    # page has no Support button.
    donation_address: str = field(default_factory=lambda: _env("DONATION_ADDRESS", "").strip())
    # NFD (.algo) names next to addresses, looked up at NFDomains' public API
    # (adx/market/names.py): one request of 20 addresses every 2 s at most.
    nfd_names: bool = field(default_factory=lambda: _env("NFD_NAMES", "1") in ("1", "true", "yes"))
    # Behind a reverse proxy (Caddy), take the client's IP from the last
    # X-Forwarded-For hop. Used in memory only, to cap ids and sockets per IP.
    trust_proxy: bool = field(default_factory=lambda: _env("TRUST_PROXY", "") in ("1", "true", "yes"))
    # The proxy's addresses (CIDRs, comma-separated): X-Forwarded-For is
    # believed only from them. Empty: from any peer.
    trusted_proxies: tuple[str, ...] = field(default_factory=lambda: tuple(
        n.strip() for n in _env("TRUSTED_PROXIES", "").split(",") if n.strip()))
    # HTTP requests to /v1 per IP: a burst, then this many a minute (429 past it).
    http_per_minute: float = field(default_factory=lambda: float(_env("HTTP_PER_MINUTE", "120")))
    http_burst: int = field(default_factory=lambda: int(_env("HTTP_BURST", "60")))
    # Open live-feed sockets: in all, and per IP (tabs, or people behind one
    # NAT). Past either, a socket is refused; the page retries with backoff.
    max_clients: int = field(default_factory=lambda: int(_env("MAX_CLIENTS", "2000")))
    max_clients_per_ip: int = field(default_factory=lambda: int(_env("MAX_CLIENTS_PER_IP", "32")))
    # Socket opens per IP: a burst, then this many a minute (each open costs
    # a ~0.5 MB snapshot). Refused opens count too.
    connects_per_minute: float = field(default_factory=lambda: float(
        _env("CONNECTS_PER_MINUTE", "12")))
    connect_burst: int = field(default_factory=lambda: int(_env("CONNECT_BURST", "16")))
    # Where the Vestige-compatible API is served (adx.api.compat), e.g. /api
    # -> /api/assets/list; any page may call it (CORS *), paced like /v1.
    # Empty: not served.
    compat_prefix: str = field(default_factory=lambda: _env("COMPAT_PREFIX", "/api").rstrip("/"))
    # Asset roles and creation (from the indexer) and pools' LP tokens,
    # supplies and fees (algod), read in the background for that API
    # (adx.market.enrich), each source on its own daily cap of requests.
    indexer_url: str = field(default_factory=lambda: _env(
        "INDEXER_URL", "https://mainnet-idx.4160.nodely.dev"))
    indexer_token: str = field(default_factory=lambda: _env("INDEXER_TOKEN", "").strip())
    enrich: bool = field(default_factory=lambda: _env("ENRICH", "1") in ("1", "true", "yes"))
    enrich_daily_requests: int = field(default_factory=lambda: int(_env(
        "ENRICH_DAILY_REQUESTS", "15000")))
    # The live chat (adx.chat) on the live socket. The admin key makes a
    # socket that sends it a moderator (hide, mute); empty: none can.
    chat: bool = field(default_factory=lambda: _env("CHAT", "1") in ("1", "true", "yes"))
    chat_admin_key: str = field(default_factory=lambda: _env("CHAT_ADMIN_KEY", "").strip())
    # The exported page (web/out, or the release the server's site symlink
    # points at): /coin is served from its coin.html with the coin's head and
    # numbers filled in, for crawlers (adx.api.seo). Empty: /coin isn't served.
    site_dir: Path | None = field(default_factory=lambda: Path(_env("SITE_DIR", ""))
                                  if _env("SITE_DIR", "") else None)
    # The site's URL, for canonical links and the sitemap. Empty: the URL in
    # the export's robots.txt (built for its site).
    site_url: str = field(default_factory=lambda: _env("SITE_URL", "").strip().rstrip("/"))
    # Browser origins allowed to call the API (the Next.js dev server).
    cors_origins: tuple[str, ...] = field(default_factory=lambda: tuple(
        o.strip() for o in _env(
            "CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000"
        ).split(",") if o.strip()))


settings = Settings()
