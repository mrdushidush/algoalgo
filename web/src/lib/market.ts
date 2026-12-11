// What the chart shows: a market, named by a key that is also its URL and
// the key its drawings and alerts are kept under.
// - An Algorand asset (AlgoAlgo's data): its asset id, "386192725".
// - A Hyperliquid market: "hl:" and the coin as Hyperliquid names it,
//   "hl:BTC", or "hl:xyz:AAPL" for a HIP-3 market (here trade.xyz's).

import { parseCoinId } from "./coin";

export type MarketKey = string;

export const DEFAULT_MARKET: MarketKey = "hl:BTC";

const HL_KEY = /^hl:[A-Za-z0-9]{1,16}(:[A-Za-z0-9_.-]{1,24})?$/;

export const isHl = (k: MarketKey) => k.startsWith("hl:");

/** The coin Hyperliquid's API takes: "BTC", "xyz:AAPL". */
export const hlCoin = (k: MarketKey) => k.slice(3);

/** The Algorand asset id of an AlgoAlgo market, else null. */
export const asaOf = (k: MarketKey): number | null => (isHl(k) ? null : parseCoinId(k));

/** A key from the URL or storage, or null if it isn't one. */
export function parseMarket(raw: string | null | undefined): MarketKey | null {
  if (raw == null) return null;
  if (HL_KEY.test(raw)) return raw;
  const id = parseCoinId(raw);
  return id == null ? null : String(id);
}

/** A market's page: /market?s= for Hyperliquid's, /coin?id= for an Algorand
 * asset, priced in `q` if given (a chart unit: usd, algo, btc… lib/pairs.ts). */
export function marketHref(k: MarketKey, q?: string): string {
  if (isHl(k)) return `/market?s=${k}`;
  return q ? `/coin?id=${k}&q=${q}` : `/coin?id=${k}`;
}
