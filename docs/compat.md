# The Vestige-compatible API

Vestige's public API (`api.vestigelabs.org`, v4) closed on 2026-12-31. This API serves the same
paths, parameters, defaults and field names, so an app moves over by changing its base URL:

```
https://api.vestigelabs.org/assets/list?...   ->   https://algoalgo.algo.xyz/api/assets/list?...
```

Free, no key. Any page may call it (`Access-Control-Allow-Origin: *`). Each IP gets a burst of 60
requests, then 120 a minute; past that, a 429 with `Retry-After`. Answers are cached for 5 seconds.

The spec we follow is Vestige's own, saved on 2026-12-03:
[vestige-openapi-v4.json](vestige-openapi-v4.json). It is Vestige Labs' document, kept here
unchanged so the compatibility tests can run now that their API is closed. `tests/test_compat.py` checks
each served path's parameters against it, and each answer against its schemas.

## Known issues

- **A thin path can skew a price.** An asset with no deep pool of its own is priced through the
  pools that reach it. The Folks fAssets reach ALGO only through AETF, and when AETF's pools run
  thin (2026-12-11: about 13 ALGO deep) their prices can be 5-10% off. `confidence` shows it.

## Served

| Path | Notes |
|---|---|
| `GET /ping` | `{"message": "pong"}` |
| `GET /networks`, `/networks/{id}` | Algorand mainnet only (`network_id=0`) |
| `GET /protocols`, `/protocols/{id}` | The venues we index: 1 Tinyman 1.1, 2 Tinyman 2.0, 3 Pact, 4 Pact StableSwap (Vestige's ids), and 18 LiquiHog STAMM 1.0, 19 LiquiHog STAMM 2.0, 20 Pact Weighted 2.0, 21 Pact Concentrated 2.0 (Vestige never listed STAMM or Pact's second generation; its ids stop at 17). `tvl` in ALGO |
| `GET /assets?asset_ids=` | Metadata, role addresses, total supply (base units) |
| `GET /assets/list` | Every filter, `order_by`, `limit`/`offset`, `denominating_asset_id` |
| `GET /assets/search?query=` | Ticker, name or id |
| `GET /assets/price?asset_ids=` | Unknown ids price at 0, as on Vestige |
| `GET /assets/{id}/candles` | Any `interval` that is a multiple of 60 s; buckets aligned to the epoch; at most 5000 (406 "Too many candles") |
| `GET /assets/{id}/history` | Volume, TVL (the asset's units in every known pool), swaps, VWAP |
| `GET /pools` | Every filter, including `other_protocol_id` |
| `GET /swaps` | Filters by asset, trader (`address`), `executor`, time; `next` pages; `order_by=offset\|value` |

As on Vestige:
- prices are in ALGO unless `denominating_asset_id` says otherwise; any priced asset can
  denominate, and USDC counts as $1;
- candle volume is in the asset's own units, unless `volume_in_denominating_asset=true`;
- a candle opens at the previous close, and a bucket with no trades is flat at it;
- swap deltas are the pool's side, in whole units;
- a pool's `fee` is in parts per million;
- an invalid `asset_ids` list gets a 400 "Invalid asset list", a missing required parameter the same
  422 body, and an unknown `order_by` is echoed back.

## Not offered

These answer `501`: `/vaults`, `/balances`, `/notes*`, `/marks`, `/wallets/*`, `/swap/v4*` (the
aggregator), `/usage`, `/protocols/volume` and `/assets/{id}/composition`.

If your app needs those, [Nodely's Vestige legacy API](https://nodely.io/docs/vestige/) documents every v4 route,
free within a daily quota.

## Where it differs

- **Venues:** Tinyman 1.1 and 2, Pact (constant-product and StableSwap, and its second
  generation's weighted and concentrated-liquidity pools), and LiquiHog's STAMM pools (both
  contract generations). Vestige also listed Algofi, HumbleSwap, rug.ninja and the LST protocols.
  Swaps, volumes and TVL on other venues are not counted.
- **History** starts on 2026-06-09 at 14:12 UTC, and grows as we follow the chain. Before
  2026-12-03 17:30 UTC it was rebuilt from an indexer's records of the same transactions and
  checked against the blocks where both exist. LiquiHog STAMM's second contract generation counts
  from 2026-12-13 on, the day it was added, and Pact's weighted and concentrated pools from
  2026-12-17 18:09 UTC on.
- **Prices** are the mid of the asset's deepest pool after each block. A pool nobody has swapped in
  for 12 hours counts as a tenth as deep when the pools are compared: nothing keeps its price in line,
  so a traded pool at least a tenth as deep prices instead. An asset that only idle pools reach is
  still priced by them. Vestige used the last trade's price, fee included. `confidence` is
  d / (d + 1000), where d is the ALGO depth on the far side of the pool that sets the price (1 for
  ALGO and USDC).
- **TVL** can't be inflated by a pool's own prices. A pool with ALGO or USDC on a side is worth
  twice that side. Any other pool is worth twice its smaller side, capped at twice the depth behind
  either asset's price. An asset's TVL is the value of the pools it is in.
- **Assets:** `rank` orders by TVL. `circulating_supply` is the total supply less what the
  asset's reserve address holds (read once a day; the whole total when no reserve is set). ALGO's
  is the ledger's ALGO in accounts. `market_cap` is price × circulating supply, but 0 when that
  is over 1,000 times the asset's TVL: there the supply sits in a contract or is a minting
  ceiling, and no one could sell it at that price. Both are 0 (unknown) until the reserve is read.
  `fully_diluted_market_cap` is price × total supply, as Vestige's, uncapped (USDC's total is 18.4
  trillion). A price stands on the asset's deepest pool, and a pool against another token counts
  as no deeper than that token's own price. `labels` are empty and views are 0;
  `include_labels` matches nothing. `/assets` leaves out an asset until its role addresses are read,
  which takes a few minutes for a newly seen asset: an unread role would look like "none".
- **Pools:** a pool's `id` comes from its address (its first 6 bytes, below 2^53); Vestige numbered
  them itself. Until a pool's own state is read, `fee` is the venue's default and `token_id` and
  `token_supply` are 0. A STAMM pool holds its pair in up to six fee tiers, each with its own LP
  token: it is one pool here, its reserves the tiers' sums, and its `fee`, `token_id` and
  `token_supply` those of its deepest tier. A pool's `created_at` is its LP token's creation, or
  failing that its first swap we saw. Reserves move with each swap. Deposits and withdrawals show
  at the pool's next swap, or at the daily read of its state, whichever comes first.
  A Pact concentrated pool has no LP token (`token_id` 0) and no reserves of its own: its
  liquidity sits in price ranges. Its reserves here are those of the 50/50 pool with the same
  price and the same value as what its liquidity holds, read from its state every 6 hours and
  moved by each swap in between; a Pact weighted pool with uneven weights is shown the same way.
- **Swaps:** each pool swap on our venues is its own row (`type` 0), so a routed trade shows as one
  row per hop. Vestige listed a route as one `type` 1 row, and counted its hops on venues we don't
  index. Both legs carry the swap's one value, where Vestige valued each leg at its own asset's
  price.
- **`volume_in_denominating_asset=true`** gives the swaps' value in the denominating asset. Vestige's
  gave the units times ALGO's price in that asset: in ALGO it equalled the units, and in USDC it was
  under the real value by the asset's price in ALGO. Without the flag, volume is the asset's units
  on both, and they match.
- **`created_at`** (assets) is the time of the asset's creation round. For some assets Vestige gave
  a later time.
- **`total_lockup`** counts the asset in DEX pools we index. For ALGO, Vestige also counted the LST
  protocols' holdings.
- **Candle windows:** the first bucket is the one that holds `start`, on every interval. Vestige
  did that for 1m and 1h, and started at the next boundary for 5m.
