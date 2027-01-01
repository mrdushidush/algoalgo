# AlgoAlgo

<p align="center">
  <a href="https://algoalgo.algo.xyz"><img src="media/live.gif" width="100%" alt="AlgoAlgo live: the Algorand heartbeat beats with each block, trades slide into the tape and the pond's coins pulse as they trade; then the Crypto section, live from Hyperliquid"></a>
</p>

Live at https://algoalgo.algo.xyz. A live Algorand DEX explorer with charts, plus a free Vestige-compatible API for market data. Built as Vestige closed (2026-12-31). It shows and explains trades; it doesn't make them: there is no swap aggregator.

- The Vestige-compatible API, what it serves and where it differs: [docs/compat.md](https://github.com/mrdushidush/algoalgo/blob/main/docs/compat.md)
- Vestige Labs' own API v4 spec, saved 2026-12-03 for the compatibility tests: [docs/vestige-openapi-v4.json](https://github.com/mrdushidush/algoalgo/blob/main/docs/vestige-openapi-v4.json)
- Running it on a server: [deploy/README.md](https://github.com/mrdushidush/algoalgo/blob/main/deploy/README.md)

**[Source code](https://github.com/mrdushidush/algoalgo/tree/main)**: it's all on the branch `main`; this page is a small branch of its own.
Get it with `git clone -b main https://github.com/mrdushidush/algoalgo.git`, and please open pull requests against `main`.

## What runs today

A live page: every Tinyman (V2 and V1.1), Pact (constant-product, StableSwap, weighted and concentrated) and LiquiHog (STAMM) swap as it lands, block by block. Swaps that routers such as HogSwap make for their users count too, hop by hop, and the tape names the router.

- **The heartbeat**: Algorand's blocks drawn as an ECG trace. Each block is a beat, taller when the block has more DEX volume, and trades blip the line as they land (buys up, sells down). Beside the trace: blocks a minute, block time, transactions a second, and the newest blocks rolling in.
- **The ticker band**: ALGO and the 50 most traded assets of the last hour, with logo, price and 1h change. It's re-ranked once a minute, prices flash as they move, hovering pauses it and a click follows the asset.
- **The pond**: each asset traded in the last hour, 24 hours or week (1H, 24H, 1W) is a bubble. Its size is its volume over the period and its color the price change. The hour comes from the live feed, the day and the week from the stored candles (`/v1/assets/window`). Trades pulse it; sharks and whales shove the neighbours.
- **The tape**: trades slide in as each block spills out. Routes and splits are shown as one trade, arbitrage cycles are marked ⚡, and repeats collapse into `×N`.
- **Between the swaps** (most blocks have none): transfers worth $2.5k+, every Folks Finance liquidation, and xALGO stakes and unstakes run in the same tape, in chain order. After two blocks that showed nothing, the next quiet block shows its biggest transfer from $1k. The **Transfers & more** switch hides them.
- **Hot list**: the pond as a table, re-sorting live.
- **Every asset** (`/assets`, and the last card of the home page): each asset in a pool we follow, with its price, its 1h, 24h and 7d moves, volume, TVL, market cap, FDV and its week as a line. Sort by any column, search by name, ticker or id, show only Tinyman-listed assets, and dust (under $1k of TVL) is hidden until asked for. Prices move live with the feed. Market cap is price × the supply outside the asset's reserve address; it and FDV are left blank past 1,000× the asset's TVL, where the supply sits in a contract or is a bridge's minting ceiling (`/v1/assets/table`, `/v1/assets/sparks`, `web/src/components/AssetTable.tsx`).
- **A page per coin** (`/coin?id=N`, from the hot list, the ticker or a bubble's card): its live price, its last hour in numbers, its trades, and a chart drawn on our own canvas, with no chart library (`web/src/components/PriceChart.tsx`, `components/chart/render.ts`, `lib/chart/`). Drag to pan both ways as on TradingView (up or down moves the values and turns that pane's auto-scale off; the newest candle can be pulled left of the edge), scroll or pinch to zoom (older candles load as the view reaches them), drag or scroll any pane's axis to stretch it and double-click it to fit it again, log scale, candles from 1m to 1D (15m and 4h are summed in the page from 5m and 1h). Six chart types (candles, hollow candles, OHLC bars, Heikin Ashi, line, area), a countdown to the next candle, the high and low in view, and a button back to the newest candle. Indicators (a searchable menu; each described once in `lib/chart/studies.ts`, the math in `lib/chart/indicators.ts`): on the price MA, EMA, Bollinger, a daily VWAP, a linear regression channel, Supertrend, Parabolic SAR and the high and low in view; in panes of their own volume, RSI, MACD, Stochastic, Stochastic RSI, ADX/DMI, ATR, CCI, Williams %R, MFI, OBV and rate of change. Their settings are set per indicator, and each can be hidden, set or removed from its legend line. The latest big trades can be marked on the candles. A drawing toolbar (trend line, ray, price and time lines, Fibonacci retracement, rectangle, measure, a magnet to the candles, hide all, undo and redo); a selected drawing gets a bar for its color, dashes, lock and delete, and its ends can be dragged. Drawings are kept per coin in the browser. Price alerts (right-click, the + by the price axis, Alt+A or the Alerts menu) ring with a chime and a pop-up on any page while the site is open, and as a browser notification when the tab is in the background (lib/chart/alerts.ts, components/AlertWatcher.tsx). A symbol search (type a ticker anywhere on the chart). The range and candle size picked last are remembered. Keys: ← → + − Home End Esc Del, Ctrl+Z/Y, Alt+T/H/V/F/A. Full screen, and a PNG of the chart.
- **Bookmarks**: lists of markets you name yourself (any coin, pair or Hyperliquid market), in a side panel on every page that collapses to a tab on the right edge (Alt+B). Add a market with the star in the search (or Ctrl+B there) or the Bookmark button on its page and in its chart's bar, which also ticks which lists keep it and makes new ones. Drag to reorder, or onto another list to move it. The panel stays beside a full-screen chart, and picking a market from it keeps the chart full screen. Kept in the browser's localStorage (`web/src/lib/bookmarks.ts`, `web/src/components/Bookmarks.tsx`).
- **Block strip, tiles and toasts** (whales, liquidations, huge transfers), plus optional sound.
- A **Hide bots** switch: most of the flow is bots.
- **Who's who**: an address with a name shows it instead of `ABCD…WXYZ`, in the tape, the coin page's trades, the toasts and the supporters list (`adx/market/names.py`, `web/src/components/Addr.tsx`). Four kinds, each styled its own way, the full address and the name's origin on hover: our curated labels (✓, each citing a public source, in `adx/market/labels.json`: nothing is guessed), accounts our code knows (Folks Finance's apps and reserve, xALGO staking, Tinyman's, Pact's and STAMM's apps, the HogSwap router, our donation address), DEX pools ("Tinyman ALGO/USDC pool"), and NFD names (`alice.algo`, only for addresses the NFD's owner verified; marked self-registered). NFD names are looked up on the server in the background (NFDomains' public API, 20 addresses a request, one request every 2 s at most, kept a day) and reach open pages as they come in.
- **Prices in USD, ALGO, FOLKS, BTC, ETH or SOL**, switchable like on an exchange. Everything converts: prices, values, 1h/5m changes, sparklines and the pond's colors (over the hour, day or week). BTC is goBTC, ETH goETH, SOL Wrapped SOL, all priced from our own pools; the server takes their closes every block so there's always a rate (`DENOM_ASSETS` in `adx/market/live.py`, `web/src/lib/denom.ts`).
- **People**: how many are watching live, and per coin who's watching it now, how many ever watched it (👁) and likes (♥, one per visitor). Clicking a coin follows it and opens a bar with its price, its hour, its watchers and a like button. Anonymous by design: the page makes a random id once (localStorage), the server keeps only a hash of it, and never IPs, cookies or names (`adx/social.py`).
- **Chat**: one live room for everyone on the site, in a side panel on every page (the tab above Bookmarks, the header's "watching live" button, or Alt+C). `$HOG` in a message becomes a chip with the coin's live price, linking to its page (the server picks the coin when the message is sent: the listed one, then the deepest). A ticker no Algorand asset has, or only an unlisted one, is Hyperliquid's market of it if there is one, with its price and 24h change: `$XRP`, `$NVDA`, `$SP500`, and `$BTC` is Bitcoin rather than an unlisted token named BTC; Algorand addresses show by name, as on the tape. The chain's news runs between messages: whale trades, ARBs over $25, Folks liquidations, donations, transfers over $50k (the 🐋 button hides it). Anonymous like the rest: you're a handle made from your visitor id ("calm-otter-3f2a"). No links: a message with a URL, a domain or an IP address is refused, so the room can't carry phishing. One message every 3 s, 280 characters, a slur filter, reports from three networks hide a message, and moderators (`ADX_CHAT_ADMIN_KEY`, typed once as `/mod <key>`) hide, mute or ban. Messages are kept 30 days (`adx/chat.py`, `web/src/lib/chat.ts`, `web/src/components/Chat.tsx`).
- **Support**: a donation panel (QR code any Algorand wallet scans, with the amount filled in), the tally and recent supporters. Donations are read from the chain like everything else: each one runs in the tape and gets a toast with confetti in the block it lands in. Only ALGO and listed assets count. Shown only when `ADX_DONATION_ADDRESS` is set (and, in a production build, equals `NEXT_PUBLIC_DONATION_ADDRESS`: deploy/README.md).
- **Unverified assets**: one that isn't on Tinyman's list shows its id after its ticker (`USDC #4242`) and an "unverified" mark. It stays out of the ticker band and the alerts, and its name is cleaned of control, bidi and zero-width characters.
- **Visitors and humans a day**, for the "100 people a day before trading" bar: `GET /v1/social/stats`. A visitor counts as human once the page saw real input, or stayed visible and focused for 30 s.
- **A Vestige-compatible API** at `https://algoalgo.algo.xyz/api`: the same paths, parameters and fields as Vestige's v4, so an app moves over by changing its base URL. It serves assets (metadata, list, search, price, candles, history), pools, swaps, protocols and networks; any page may call it. What it serves and where it differs: [docs/compat.md](https://github.com/mrdushidush/algoalgo/blob/main/docs/compat.md). Code in `adx/api/compat.py`; asset roles and creation times, and pools' LP tokens, supplies and fees, are read in the background on their own daily budget (`adx/market/enrich.py`). `tests/test_compat.py` holds every served path's parameters and every answer to the saved spec.

```
algod (Nodely, blocks with apply data)
  -> adx.chain   block walk, inner txns, Vestige's txn-counter offsets
  -> adx.decode  Tinyman V2 (from its logs + local delta), Tinyman V1.1 (transfers + the pool's
                 local delta, excess worked back), Pact (transfers + global delta),
                 Pact weighted + concentrated (the pool's event + the vault's booking),
                 LiquiHog STAMM (transfers + its tiers' summed reserves in the global delta),
                 chain events: transfers, Folks liquidations, xALGO mint/burn (events.py)
  -> adx.market  pools from the swaps' own deltas, prices, trades, last-hour stats
  -> adx.api     FastAPI: /v1/health, /v1/live/snapshot, WS /v1/live (people: adx.social,
                 the chat: adx.chat),
                 /v1/assets/{id}/candles, /v1/assets/window, /v1/assets/table,
                 /v1/assets/sparks, /v1/social/stats;
                 /api/*: Vestige's v4 (compat.py)
  -> web/        Next.js page
```

With a database (`ADX_DSN`), every round is stored with its swaps (amounts, and the pool's
reserves after each), the pools, the assets and a cursor, in one transaction per round.
- **On restart**, the server rebuilds the page's last hour from the database in a few seconds and catches up the rounds it missed, so no round is lost.
- **`adx backfill`** stores past rounds; `adx gaps` and `adx db` show what is stored.
- **Candles:** each round also stores a tick per asset it traded (its price after the block, from its deepest pool, the volume, the units of it moved and its lockup across known pools), and TimescaleDB continuous aggregates build 1m, 5m, 1h and 1d candles on them, in USD and in ALGO: `GET /v1/assets/{id}/candles?interval=5m&start=&end=&denom=usd|algo`. Each candle opens at the previous close. `adx ticks` derives the ticks of rounds stored before ticks existed, from the database alone; `adx ticks --update` puts units and lockup on ticks stored before those columns.

Without a database, the state lives in memory and a start replays the last 30 minutes from the chain.

On a server, Postgres + TimescaleDB and the app run in one compose project: see [deploy/README.md](https://github.com/mrdushidush/algoalgo/blob/main/deploy/README.md).

## Run it locally

The commands below are for Windows; elsewhere use `venv/bin/python`.

```
# API + ingest: http://127.0.0.1:8400
python -m venv venv
venv\Scripts\python -m pip install -e ".[dev]"
venv\Scripts\python -m adx.cli serve

# the page: http://localhost:3000
cd web
npm install
npm run dev
```

`venv\Scripts\python -m adx.cli tail` prints the live tape in the terminal, with no web app. Pass `--hide-bots` to hide bot trades.

Tests: `venv\Scripts\python -m pytest`. The storage tests need `ADX_TEST_DSN` (a database whose name ends in `_test`; see deploy/README.md) and are skipped without it. Decoders are tested against real mainnet blocks in `tests/fixtures/blocks`; `scripts/save_fixture_blocks.py` adds more.

Settings (env or a gitignored `.env` at the repo root, all optional):

| Variable | Default |
|---|---|
| `ADX_ALGOD_URL` | `https://mainnet-api.4160.nodely.dev` |
| `ADX_FALLBACK_ALGOD_URL`, `ADX_FALLBACK_ALGOD_TOKEN` | empty: none. A second algod, read only while the first one is paused (a 403 or a daily cap) |
| `ADX_FALLBACK_MAX_RATE` | `2`: requests a second to it at most |
| `ADX_DSN` | empty: no database |
| `ADX_MAX_CATCHUP_ROUNDS` | `30857` (a day; past it, restart near the tip and leave the gap to `adx backfill --gaps`) |
| `ADX_FETCH_CONCURRENCY` | `6` (blocks fetched at once) |
| `ADX_DAILY_REQUESTS`, `ADX_DAILY_GB` | `90000`, `2.5`: daily caps on the block source; at a cap ingest pauses until 00:00 UTC (after a 403: 5 min, doubling to an hour). On Nodely's free tier (2 GB a day) set `ADX_DAILY_GB` to `1.8`: see deploy/README.md on Nodely's quota |
| `ADX_MAX_RATE` | `5`: requests a second to the block source at most (0: no limit); only catching up comes near it |
| `ADX_WARM_START_SECONDS` | `1800` |
| `ADX_API_PORT` | `8400` |
| `ADX_DATA_DIR` | `./data` (without a database, also `social.sqlite3`: watchers, likes, visits, donations; and `chat.sqlite3`) |
| `ADX_CHAT` | on: the live chat. `0` turns it off |
| `ADX_CHAT_ADMIN_KEY` | empty: nobody can moderate (reports still hide messages). A long random secret; a page that sends it (`/mod <key>` in the chat) can hide, mute and ban |
| `ADX_DONATION_ADDRESS` | empty: no Support button. An Algorand address; payments to it are shown and tallied |
| `ADX_NFD_NAMES` | on: NFD (.algo) names next to addresses, from api.nf.domains. `0` turns the lookups off |
| `ADX_TRUST_PROXY` | off. Behind a reverse proxy, take the client IP from `X-Forwarded-For` (memory only: caps ids per IP a day) |
| `ADX_COMPAT_PREFIX` | `/api`: where the Vestige-compatible API is served. Empty: not served |
| `ADX_ENRICH` | on (with a database): read asset roles and creation, and pools' LP info, for that API. `0` turns it off |
| `ADX_INDEXER_URL`, `ADX_INDEXER_TOKEN` | `https://mainnet-idx.4160.nodely.dev`, no token: where asset roles and creation rounds are read |
| `ADX_ENRICH_DAILY_REQUESTS` | `15000`: the enricher's own daily cap, for algod and the indexer each (the follower's cap is untouched) |

The web app reads `NEXT_PUBLIC_API_URL` (default `http://127.0.0.1:8400`) and `NEXT_PUBLIC_SITE_URL` (the public address, for the share card's absolute URLs; default `http://localhost:3000`).

**Logos.** The most traded assets' logos are served from `web/public/logos/{id}.webp`. Any other asset uses the API's logo URL (from Tinyman's list or Pera's CDN), and an asset with neither gets a generated avatar. To refresh the set, with the API running:

```
cd web
node scripts/fetch-logos.mjs --api http://127.0.0.1:8401 --top 75
```

The script ranks assets by 24h volume (from the candles) and by pool depth, takes the top 75 of each plus a pinned list of majors, and re-encodes every image through sharp, which comes with next. SVGs are skipped. It also skips any asset Pera marks suspicious, and it keeps the logos already on disk. It rewrites `src/lib/logos.generated.ts`.

`ADX_ALGOD_URL` must serve blocks with apply data (inner transactions, state deltas, logs), as
Nodely's public algod does. Following is steady load: don't point it at a node that something
latency-sensitive depends on.

## Contributing

Issues and pull requests are welcome. Before a pull request: `python -m pytest` (the storage tests
need `ADX_TEST_DSN`) and, in `web/`, `npx tsc --noEmit`. A new decoder comes with a real mainnet
block in `tests/fixtures/blocks` that shows it working.

Curated address labels (`adx/market/labels.json`) need an https source anyone can check that ties
the address to the name. Labels without one are not merged.

## Security

Please report vulnerabilities privately: see [SECURITY.md](https://github.com/mrdushidush/algoalgo/blob/main/SECURITY.md).

## Credits

- The chart's indicator math and drawing tools are vendored from
  [TradeCanvas](https://github.com/bonguynvan/tradecanvas) (MIT, see
  `web/src/vendor/tradecanvas/LICENSE`, also served at `/licenses/tradecanvas.txt`).
- Asset logos in `web/public/logos` belong to their projects. They are fetched from Tinyman's asset
  list and Pera's public CDN and re-encoded (`web/scripts/fetch-logos.mjs`).
- The color palette starts from LiquiHog's.
- Market data for the Crypto, Stonks and Metals sections comes from Hyperliquid's public API, called
  from the visitor's browser.

## License

MIT: see [LICENSE](https://github.com/mrdushidush/algoalgo/blob/main/LICENSE). The vendored TradeCanvas code keeps its own MIT notice.
