// A chart price in its currency: $ for USD, Ⱥ for ALGO, ₿ Ξ ◎ for a pair
// quoted in BTC, ETH or SOL, small ones with enough significant digits to
// tell them apart.

import { smallNumber } from "@/lib/format";

/** What a chart is priced in: dollars, ALGO, or another coin (a pair: ETH/BTC). */
export type Unit = "usd" | "algo" | "btc" | "eth" | "sol" | "folks";

/** Each one: the Algorand asset that quotes it (goBTC stands for BTC, goETH
 * for ETH, Wrapped SOL for SOL, as in denom.ts) and its sign. An empty sign
 * puts the ticker after the number (12.5 FOLKS). */
export const UNITS: { k: Unit; id: number | null; sym: string; label: string }[] = [
  { k: "usd", id: null, sym: "$", label: "USD" },
  { k: "algo", id: 0, sym: "Ⱥ", label: "ALGO" },
  { k: "btc", id: 386192725, sym: "₿", label: "BTC" },
  { k: "eth", id: 386195940, sym: "Ξ", label: "ETH" },
  { k: "sol", id: 887648583, sym: "◎", label: "SOL" },
  { k: "folks", id: 3203964481, sym: "", label: "FOLKS" },
];

export const isUnit = (u: unknown): u is Unit => UNITS.some((x) => x.k === u);

export const unitOf = (u: Unit) => UNITS.find((x) => x.k === u) ?? UNITS[0];

/** The candles API's denom: usd, algo, or the quoting asset's id. */
export const unitParam = (u: Unit) => (u === "usd" || u === "algo" ? u : String(unitOf(u).id));

/** A number with the unit's sign: $1.20, ₿0.0312, 12.5 FOLKS. */
export function withUnit(unit: Unit, num: string): string {
  const { sym, label } = unitOf(unit);
  return sym ? `${sym}${num}` : `${num} ${label}`;
}

export function fmtUnit(unit: Unit, v: number | null | undefined): string {
  if (v == null || !isFinite(v)) return "—";
  const a = Math.abs(v);
  // Every digit a candle can move, never "12.6k": goETH is Ⱥ12,639, goBTC Ⱥ401,219.
  if (a >= 1000) {
    const d = a >= 10000 ? 0 : 1;
    return withUnit(unit, v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
  }
  if (a >= 1) return withUnit(unit, v.toFixed(a >= 100 ? 2 : 4));
  return withUnit(unit, smallNumber(v, 4));
}
