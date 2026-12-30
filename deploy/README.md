# Running AlgoAlgo on a server

Postgres + TimescaleDB and the app (ingest + API in one process) run in their own compose
project in `/opt/adx`. The stack is built to share a box with other services:

- **Caps:** db 0.3 core / 1 GB, app 0.2 core / 512 MB. Neither swaps. `cpu_shares: 64` makes
  both yield first when the box runs short.
- **No algod of its own:** the app reads blocks from Nodely's public algod (`ADX_ALGOD_URL`).
- **Ports bind to 127.0.0.1 only:** db on 5433, API on 8400. Reach them by ssh tunnel. The public
  site goes through an edge Caddy (below).

| Path | Contents |
|---|---|
| `/opt/adx/compose.yaml` | copied from `deploy/compose.yaml` by every push |
| `/opt/adx/.env` (600) | `POSTGRES_PASSWORD` and the superuser `adx`'s `ADX_DSN` (db, admin work); made once on the server, never printed |
| `/opt/adx/app.env` (600) | the app's `ADX_*` settings, its `ADX_DSN` logging in as `adx_app` (written by `deploy/app_role.sh`) |
| `/opt/adx/src/` | the working tree as of the last push: root's, readable by group 10001, read-only in the containers |
| volumes `adx_pgdata`, `adx_deps`, `adx_appdata` | the database, the app's Python deps, its data dir |

## Push and run

The scripts read the server from `ADX_VPS` (an ssh destination), set in the environment or in
`deploy/local.env`, which is gitignored:

```
# deploy/local.env
ADX_VPS=root@203.0.113.9
ADX_CADDY=edge-caddy-1          # the edge Caddy's container name (push-web.sh only)
```

```
sh deploy/push.sh            # copy the working tree, recreate the app
sh deploy/push.sh --copy     # copy only
```

Before the app starts, the one-shot `deps` service installs `deploy/requirements.lock` into
the `adx_deps` volume (`deploy/deps.sh`): every file hash-checked, wheels only, and only
when the lock changed (~40 s). The app mounts it read-only, and `deploy/app.sh` refuses
to start on a venv that doesn't match the lock. After changing `pyproject.toml`,
regenerate the lock (the command is in `deploy/deps.sh`).

**The containers' limits:**
- The app runs as uid 10001 with no capabilities and `no-new-privileges`, under a
  pids limit of 128.
- Its filesystem is read-only, except `/tmp` (in memory) and `/data`.
- It talks to Postgres as `adx_app`: not a superuser, but the owner of the app's
  tables and views (`deploy/db/app_role.sql`; the refresh jobs keep running as `adx`).
  `deploy/app_role.sh` (on the box, safe to re-run) makes the role and `app.env`.
- New volumes must belong to 10001 before first use:
  `docker run --rm -v VOL:/x --entrypoint chown IMAGE -R 10001:10001 /x`.

On start, the app:
- rebuilds the page's last hour from the database (~70 s at a busy hour, 0.2 core);
- catches up the rounds it missed, up to a day (`ADX_MAX_CATCHUP_ROUNDS`);
- follows the tip.

```
ssh $ADX_VPS 'cd /opt/adx && docker compose logs --tail 50 app'
ssh $ADX_VPS 'cd /opt/adx && docker compose exec -T app sh /src/deploy/app.sh db'
ssh $ADX_VPS 'cd /opt/adx && docker compose exec -T app sh /src/deploy/app.sh gaps'
ssh $ADX_VPS 'cd /opt/adx && docker compose exec -T db psql -U adx -d adx'
```

Use `--tail`, or wrap `logs -f` in `timeout`: an orphaned remote `-f`
outlives its ssh session.

## Public site

The page is plain static files (`ADX_EXPORT=1 next build`), so no Node process runs. An edge
Caddy serves them and proxies `/v1/*` (the live websocket included) and `/api/*` to the app.

```
sh deploy/push-web.sh dex.example.algo.xyz   # build for that host, publish, reload Caddy
```

The script does four things:
- builds `web/out` for the site: its URL in the share cards, its `/v1` as the API, the pinned
  donation address (below);
- unpacks the pages into `/opt/adx/www/releases/<time>` and points the `site` symlink at them in
  one rename (the last 3 releases are kept; to roll back, point `site` at an older one);
- writes `/opt/adx/caddy/sites/dex.caddy` from `deploy/caddy/site.caddy`;
- has the running Caddy validate the new config before it reloads. A config it refuses is put back as it was.

**For search engines and AI crawlers** (`adx/api/seo.py`): `/coin` and `/sitemap.xml` go to the
app, not to the files. The app reads the published pages read-only (`/opt/adx/www` mounted at
`/srv/adx`, `ADX_SITE_DIR=/srv/adx/site` in `deploy/compose.yaml`) and serves `coin.html` with the
coin's title, description, canonical link and an About block filled in; the site's URL comes from
the `Sitemap:` line of the published `robots.txt`. So **push.sh before push-web.sh** when both
change: a Caddy that sends `/coin` to an app without the route would answer 404. While the app is
down, Caddy serves the plain `coin.html` (with the 502). Search consoles' ownership tags go in
`web/.env.production.local` (git ignores it) as `GOOGLE_SITE_VERIFICATION=` (Search Console's
"HTML tag" token) and `BING_SITE_VERIFICATION=` (Bing Webmaster Tools' `msvalidate.01`), then
push-web.sh.

**Wiring the edge Caddy, once:**
- **`adx-edge`:** a Docker network that no compose project owns, so a `down` of either keeps it
  (`docker network create adx-edge`). The app joins it as `adx-api` (`deploy/compose.yaml`).
- **The Caddy container** joins `adx-edge`, mounts `/opt/adx/caddy` at `/etc/caddy/adx` and
  `/opt/adx/www` at `/srv/adx`, and runs `caddy run --config /etc/caddy/adx/edge.Caddyfile`
  (`deploy/caddy/edge.Caddyfile`: the box's own Caddyfile, if any, plus `sites/*.caddy`).
  Hardened: every capability dropped but `NET_BIND_SERVICE`, and `no-new-privileges`. A file it
  serves must then be readable through its permission bits alone; push-web.sh's files are.
- **The client IP:** set `ADX_TRUST_PROXY=1` and `ADX_TRUSTED_PROXIES` to the `adx-edge` subnet:
  the app then takes each visitor's IP from Caddy's `X-Forwarded-For` (in memory only, to cap
  sockets and ids per IP) and believes that header from Caddy alone.
- **DNS:** an A record to the server. Caddy gets the certificate itself (HTTP-01 on port 80). An
  NFD name works (`name.algo.xyz`, set in NFD Manager → DNS Editor, NFD v3+).

**Security headers** (`deploy/caddy/site.caddy`): HSTS, nosniff, `X-Frame-Options: DENY`,
`Referrer-Policy: no-referrer` (logo hosts don't learn the page), a Permissions-Policy, COOP, no
`Server` banner, and a CSP listing everything the page loads: its own scripts and styles, images
from the site and the 2 logo hosts, no fonts, workers or frames. Sounds are WebAudio, with nothing
fetched.
- **Hyperliquid** (the Crypto, Stonks and Metals sections): `connect-src` allows
  `https://api.hyperliquid.xyz` and `wss://api.hyperliquid.xyz`. Those pages, the symbol search and
  alerts on a Hyperliquid market call its public API from the visitor's browser (no key, each
  visitor's own rate budget), so Hyperliquid sees the visitor's IP. Every page does, the Algorand
  ones too: 1.5 s after load the section tabs follow BTC, the S&P 500 and gold for their live lines
  (one websocket, three `activeAssetCtx` streams, ~1 KB/s; `components/SectionTabs.tsx`). A section
  page also follows the trades of its 30 busiest markets (heartbeat, map, tape) and loads each
  table row's 24h sparkline (paced: 20 at once, then one per 1.5 s).
- **Something new the page loads** (a font, a host, a worker): add it to the CSP first, or the
  browser blocks it.
- **To see what a policy would block:** rename the header to `Content-Security-Policy-Report-Only`,
  push with `--no-build`, and listen for `securitypolicyviolation` events in the page.

**The donation address** is pinned twice, and the page shows it only when both agree.
- On the server, `ADX_DONATION_ADDRESS` in `/opt/adx/.env`, copied into the app's `app.env` by
  `sh /opt/adx/src/deploy/app_role.sh`. The app checks its checksum at start
  and logs an error (no donations) if it is wrong.
- In the page, `NEXT_PUBLIC_DONATION_ADDRESS=` in `web/.env.production` (public, so it can be
  committed). `push-web.sh` checks its form.

To set it:
1. Copy it from the wallet's own Receive screen into both files. Never from a chat or a web page.
2. On the box, run `sh /opt/adx/src/deploy/app_role.sh`. Locally, run `sh deploy/push.sh`, then
   `sh deploy/push-web.sh SITE`.
3. Scan the live QR with a second phone. Check all 58 characters against the wallet.
4. Send 0.1 ALGO and see it land in the tape and the tally.

Only ALGO and assets on Tinyman's list count as donations. Anything else sent to the address is
ignored: a made-up token would show its made-up name and price.

**Load guards** (per IP = an IPv4 address, or an IPv6 /64):
- **Sockets:** at most `ADX_MAX_CLIENTS` (2000) open in all and `ADX_MAX_CLIENTS_PER_IP` (32) per IP.
  Opens per IP: a burst of `ADX_CONNECT_BURST` (16), then `ADX_CONNECTS_PER_MINUTE` (12).
  Past any of these, the handshake gets a 403 and the page retries with backoff.
- **Origin:** a socket opened from another website's page is refused (403).
- **Messages in:** at most 4 KiB each (uvicorn closes 1009). One over 512 characters, or more than
  30 dropped in 10 s past the burst of 30, closes the socket (1008). A socket sending more than
  16 KiB in a second is cut at the transport before its frames are parsed (`adx/api/wsguard.py`).
- **Messages out:** each send to a page has 20 s, so a page that stops reading loses its slot.
- **HTTP:** `/v1/*` per IP: a burst of `ADX_HTTP_BURST` (60), then `ADX_HTTP_PER_MINUTE` (120); past
  it, 429. Candles are cached 5 s, social stats 60 s. The API's reads have their own 2 Postgres
  connections with a 3 s statement timeout; when both are taken, a fast 503.
- **The compatible API** (`/api/*`, docs/compat.md): paced the same, on buckets of its own (a
  client of it doesn't eat a visitor's /v1 share). Answers are cached 5 s per path and parameters, the
  asset table it lists from is rebuilt at most once a minute, pools' LP info every 5 minutes.
  `Access-Control-Allow-Origin: *` (nothing there is per user).
- **Snapshot:** ~0.5 MB of JSON, serialized once a block instead of once a visitor.
- **Health:** the public `/v1/health` shows only `round`, `tip`, `lag` and `live`. The full
  `/health` (`clients`, `sockets_refused`, `sockets_throttled`, `sockets_cut`, `snapshot_builds`,
  the source's budget) isn't proxied by Caddy: `curl 127.0.0.1:8400/health` on the box.
- **A round that can't be stored** because of what is in it is tried 4 times (~20 s), then left out,
  so the feed goes on: an error in the log, `left_out` in `/health`, and a gap in `adx gaps`. After a
  fix, `adx backfill --gaps` fills it. A database or node that is down never costs a round.

## From your machine

Tunnels (each runs until stopped):

```
ssh -N -L 127.0.0.1:5433:127.0.0.1:5433 $ADX_VPS   # the database
ssh -N -L 127.0.0.1:8401:127.0.0.1:8400 $ADX_VPS   # the API
```

- **The page on the server's data:** `npm run dev` in `web/`, then open
  `http://localhost:3000/?api=8401`. The `?api=` override works in dev builds only.
- **Tests:** they use `ADX_TEST_DSN` from the repo's `.env` (gitignored), e.g. an `adx_test`
  database through the tunnel. The tests empty that database, and refuse any database whose name
  doesn't end in `_test`.

## Nodely's daily quota (read this before any bulk download)

Since 2026-12-15, Nodely's free tier allows, per UTC day ([policy](https://nodely.io/docs/free/policy), read 2026-12-25):

| Work units (NWU) | Bytes | Rate for "bot traffic" (no browser `Referer`/`Origin`) |
|---|---|---|
| 256k | 2 GB | 5 NWU/s |

Calls have [different prices](https://nodely.io/docs/access/nwu/): 1 NWU for an ordinary algod read or a long poll, 2 for a
block, 3 for an indexer lookup, 10 for an indexer search through history.

- **Past the quota:** a growing share of requests gets a 403, then all of them until 00:00 UTC.
  Refusals at the edge cost no NWU.
- **The quota is per IP,** and per site or user agent: anything else on the server's IP that uses
  Nodely shares it.
- **Following costs** ~62k requests and ~2 GB a day (blocks are ~64 KB gzipped). That is ~93k NWU (a long
  poll and a block a round), well inside the quota: the bytes run out first.
- **The compatible API's background reads** (`adx/market/enrich.py`: asset roles and creation,
  pools' LP token, supply and fee) have caps of their own, `ADX_ENRICH_DAILY_REQUESTS` (15k) for
  algod and for the indexer each, one read every 0.5 s per source. Most of it is spent once after
  the first start (each stored asset and pool read once, busiest first); then new assets, and pools
  that traded, a day after their last read. `/health` shows it under `enrich`.

**So the app caps itself.** The caps are `ADX_DAILY_REQUESTS` (90k) and `ADX_DAILY_GB` (2.5). The
default of 2.5 is above the free tier's 2 GB, so set `ADX_DAILY_GB=1.8` there:
- at a cap, it pauses until 00:00 UTC, then catches up, at `ADX_MAX_RATE` (5) requests a
  second at most (the source's rate limit is per IP too);
- after a 403, it pauses 5 min, doubled by each 403 in a row up to an hour (a success ends
  the run), instead of piling up refused requests;
- the day's usage is stored in `source_usage` (the enricher's as `enrich-algod` and
  `enrich-indexer`), so a restart doesn't reset a cap;
- `adx db` and `/health` show it.

**Following alone uses an IP's whole free quota.** To follow all day, set a fallback node (below), use
a paid Nodely plan, or ask Nodely about its free tier for
[public goods projects](https://nodely.io/docs/unlimited/public-goods-projects/).

### A fallback node

With `ADX_FALLBACK_ALGOD_URL` set, a pause (a 403 or a cap) doesn't stop the page: blocks, and the
few state reads made while following, come from that node until the source answers again. The source
is tried once at the end of each pause. Any mainnet algod does; it needn't be archival, since only
rounds near the tip are read from it.

- **What it's asked:** a long-poll and a block per round (~0.7 requests a second, and at most
  `ADX_FALLBACK_MAX_RATE`, 2), half a second after each commit, when a node is least busy.
- **If it's down too,** the app asks again every 30 s. If it no longer holds the round needed (a
  non-archival node keeps about the last 1000), the app waits for the source, as without a fallback.
- **Backfills never use it,** and neither do the compatible API's background reads.
- **To leave quota for others on the IP,** set `ADX_DAILY_GB` below what Nodely allows: at the cap
  the app moves to the fallback before anyone is refused.
- `/health` shows it under `fallback` (`active`, and its requests and bytes today).

Give the app the node's ordinary API token, never its admin token.

## Backfill

- **The cost:** 90 days of blocks is ~2.8 M requests and ~180 GB gzipped. That is over a month of
  an IP's entire free quota, so no rate limit makes it fit on the free tier.
- **History** starts when the database does and grows as the app follows.

The command is resumable and idempotent, and obeys the same daily caps:

```
python -m adx.cli backfill --days N   # before the oldest stored round
python -m adx.cli backfill            # resume the saved job
python -m adx.cli backfill --gaps     # fill holes (e.g. after a long stop)
```

## History from the indexer

`adx history` stores the same rows from the indexer's answers instead of whole blocks: the block
headers (each round's time and txn counter), every call to the Tinyman V2 validator, and every
txn touching another venue's pool (Tinyman V1.1, Pact, STAMM). `adx/chain/indexed.py` rebuilds a
block from them for the same decoders, so it is a small fraction of the download (see the
numbers below). Run it from a machine that doesn't share the server's IP, against the database
through the tunnel:

```
python -m adx.cli history fetch --days 90 --dir data/history-90d   # to disk; again to go on
python -m adx.cli history check --from R --to R --dir data/...     # stored rounds: writes nothing
python -m adx.cli history import --dir data/history-90d            # again to resume
```

- **fetch** pages each search over the whole range into an archive on disk (gzip JSON lines,
  5,000 rounds a file) and saves each search's next page in its `manifest.json`: a stopped fetch
  goes on from there. It caps itself at `--max-gb` (4) and `--max-requests` (150k) a UTC day, at
  `--rate` (10) requests a second. With `ADX_DSN` it opens the database read-only for the pool
  list.
- **check** rebuilds rounds the database already holds and compares every swap with the stored
  one (all fields but `top_index`) and each asset's last price of every hour with the stored
  ticks. Read-only.
- **import** writes as a backfill does, under the `history` cursor, resting after each write as
  long as it took (`--duty` 0.5: the live app writes the same database). Afterwards, move the page's
  `DATA_START` (`web/src/lib/useCandles.ts`) and the docs' "history starts" line.
- **Parts at once** (`--from/--to`, a `--cursor` each, `--warm` rounds run through unwritten
  before each part's start) are several times faster, but a part's pool book starts from what the
  others have stored by then: a thin pool whose last swap before the part is older than its warm-up
  is missing, and its assets are priced wrong or not at all near the part's start (one six-month
  import in 11 parts: swaps all identical, but 26k swap values and some thin assets' closes off,
  up to 13×). After the last part, price the whole range again in time order from the stored swaps
  (`backfill.replay(..., whole=False)` + `Store.replace_ticks`, then refresh the candles), and
  `check` a window after each part's start. One import alone needs none of this.
- **What differs from a block backfill:** `top_index` is the intra-round offset (it counts inner
  txns), and the blocks' `txns` is 0 (not known). A pool of the other venues that no search lists
  is missed: one gone before the database's first round that neither Pact's nor STAMM's factories
  made.

## Candles

Every stored round writes a tick per asset it traded; TimescaleDB's continuous aggregates
(`candles_1m` → `_5m` → `_1h` → `_1d`) refresh themselves in the background, and the newest
buckets are aggregated at query time. A backfill refreshes the range it wrote. For rounds stored
without ticks, derive them from the database (no Nodely requests):

```
cd /opt/adx && docker compose exec -T app sh /src/deploy/app.sh ticks
```

Changing a candle view's definition in `schema.sql` needs the views dropped first
(`DROP MATERIALIZED VIEW candles_1d, candles_1h, candles_5m, candles_1m`): `IF NOT EXISTS`
keeps the old one. They come back on the next start; then refresh them over the stored range.

Ticks carry `units` (the asset's whole units moved) and `lockup` (its units in every known pool).
Ticks stored before those columns existed have none: fill them once, from the database (no Nodely
requests; it only fills NULLs, so it can be run again):

```
cd /opt/adx && docker compose exec -T app sh /src/deploy/app.sh ticks --update
```

## Stop

```
cd /opt/adx && docker compose down        # stop; keeps the data volumes
```

`docker compose down -v` also deletes the database volume, with every stored round: take a
`pg_dump` first.
