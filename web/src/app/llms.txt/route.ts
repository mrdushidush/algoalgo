// /llms.txt: what the site is and how to use it, in plain Markdown for
// language models and AI agents (llmstxt.org). Built with the site.

import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

const S = SITE_URL;

const TEXT = `# AlgoAlgo

> A live explorer for Algorand's decentralized exchanges: every swap on Tinyman, Pact and LiquiHog as each block lands (about every 3 seconds), with prices, charts, volume, TVL and market caps for every Algorand Standard Asset (ASA). Free, no sign-up, no wallet.

AlgoAlgo reads every block of Algorand mainnet itself. A coin's price is the mid of its deepest pool after each block, in ALGO and in USD (USDC taken as $1). Its stored history starts on 2026-12-03.

## Pages

- [Live market](${S}/): Algorand's heartbeat, the coins moving most, and the trade tape as blocks land: whale trades, arbitrage cycles, liquidations.
- [Every Algorand asset](${S}/assets): one sortable, searchable table: price, 1h/24h/7d change, volume, TVL, market cap and FDV.
- [A coin's page](${S}/coin?id=386192725): \`/coin?id=<ASA id>\` (0 is ALGO): its live price and chart, its pools and every swap. The example is goBTC.

## API

A free API with the same paths, parameters and field names as Vestige's public API (v4), which closes on 2026-12-31: an app moves over by changing its base URL from \`https://api.vestigelabs.org\` to \`${S}/api\`. No key, any origin (CORS \`*\`); each IP gets a burst of 60 requests, then 120 a minute.

- \`GET ${S}/api/assets/list?denominating_asset_id=0\`: every asset, ranked by TVL, prices in ALGO (\`31566704\`: in USDC).
- \`GET ${S}/api/assets/price?asset_ids=386192725,31566704\`: prices now.
- \`GET ${S}/api/assets/386192725/candles?interval=3600&start=<unix time>\`: OHLC and volume.
- \`GET ${S}/api/pools?asset_1_id=386192725\`: pools, with their reserves.
- \`GET ${S}/api/swaps?asset_id=386192725\`: the latest swaps.
`;

export function GET() {
  return new Response(TEXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
