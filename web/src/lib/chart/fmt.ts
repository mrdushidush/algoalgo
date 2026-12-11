// A chart price in its currency: Ⱥ for ALGO, $ for USD, small ones with
// enough significant digits to tell them apart.

import { smallNumber } from "@/lib/format";

export type Unit = "usd" | "algo";

export function fmtUnit(unit: Unit, v: number | null | undefined): string {
  if (v == null || !isFinite(v)) return "—";
  const sym = unit === "algo" ? "Ⱥ" : "$";
  const a = Math.abs(v);
  // Every digit a candle can move, never "12.6k": goETH is Ⱥ12,639, goBTC Ⱥ401,219.
  if (a >= 1000) {
    const d = a >= 10000 ? 0 : 1;
    return `${sym}${v.toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  }
  if (a >= 1) return `${sym}${v.toFixed(a >= 100 ? 2 : 4)}`;
  return `${sym}${smallNumber(v, 4)}`;
}
