// Pairs: an Algorand coin priced in another (ALGO/BTC, ETH/BTC), as a
// coin's page with ?q=btc (its chart priced in BTC). Live prices here, from
// both coins' prices in ALGO, as the API builds the pair's candles
// (adx/market/pairs.py). BTC, ETH and SOL are goBTC, goETH and Wrapped SOL.

import { UNITS, unitOf, type Unit } from "./chart/fmt";
import { tickerOf } from "./format";
import type { LiveState } from "./store";
import { ALGO, type AssetSum, type Meta } from "./types";

type Live = Pick<LiveState, "algo" | "assets" | "algoUsd">;

/** The pairs the search lists before anything is typed: [base asset, quote]. */
export const PAIRS: [number, Unit][] = [
  [ALGO, "btc"],
  [ALGO, "eth"],
  [386195940, "btc"], // ETH/BTC
  [887648583, "btc"], // SOL/BTC
  [887648583, "eth"], // SOL/ETH
  [ALGO, "sol"],
  [3203964481, "algo"], // FOLKS/ALGO
  [386192725, "algo"], // BTC/ALGO
];

/** A coin's page, priced in `q` (a pair) or as the visitor's currency says. */
export function pairHref(id: number, q?: Unit | null): string {
  return q ? `/coin?id=${id}&q=${q}` : `/coin?id=${id}`;
}

/** A coin's name in a pair: the coin a unit stands for (goETH is ETH), else its ticker. */
export function pairTicker(m: Meta | null | undefined, id: number): string {
  if (id === ALGO) return "ALGO";
  return UNITS.find((u) => u.id === id && u.k !== "algo")?.label ?? tickerOf(m, id);
}

function sumOf(s: Live, id: number): AssetSum | null | undefined {
  return id === ALGO ? s.algo : s.assets[id];
}

/** A coin's live price in ALGO. */
function inAlgo(s: Live, id: number): number | null {
  if (id === ALGO) return 1;
  const a = s.assets[id];
  if (!a) return null;
  return a.pa ?? (a.p != null && s.algoUsd ? a.p / s.algoUsd : null);
}

/** A coin's live price in a unit: USD, ALGO, or another coin (null if either isn't priced). */
export function pxIn(s: Live, id: number, unit: Unit): number | null {
  if (unit === "usd") return id === ALGO ? s.algoUsd : s.assets[id]?.p ?? null;
  const a = inAlgo(s, id);
  if (unit === "algo" || a == null) return a;
  const q = inAlgo(s, unitOf(unit).id!);
  return q ? a / q : null;
}

/** Its change over the last hour (or 5 minutes) in that unit. */
export function chgIn(s: Live, id: number, unit: Unit, window: "1h" | "5m" = "1h"): number | null {
  const pick = (x: AssetSum | null | undefined) => (window === "1h" ? x?.c1h : x?.c5m) ?? null;
  const c = pick(sumOf(s, id));
  if (c == null) return null;
  const q = unitOf(unit).id;
  if (q == null) return c;
  const qc = pick(sumOf(s, q));
  return qc == null ? null : (1 + c) / (1 + qc) - 1;
}
