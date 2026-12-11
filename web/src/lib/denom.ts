"use client";

// Prices in USD, ALGO, FOLKS, BTC, ETH or SOL, switchable like on any
// exchange. The server prices everything in USD; another denomination is
// the same number divided by that asset's USD price, from our own pools:
// goBTC stands for BTC, goETH for ETH, Wrapped SOL for SOL (the server
// takes their closes every block, adx/market/live.py DENOM_ASSETS).
//
// Changes and sparklines convert too: an asset up 2% in USD while ALGO is
// up 5% is down ~2.9% in ALGO. A denomination with no price yet (SOL's pool
// can go an hour without a trade) falls back to USD.

import { useMemo } from "react";
import { fmtAmount, fmtPrice, fmtUsd, smallNumber } from "./format";
import { getPrefs, usePrefs } from "./prefs";
import { live, useLive, type LiveState } from "./store";
import type { AssetSum } from "./types";

export type DenomKey = "USD" | "ALGO" | "FOLKS" | "BTC" | "ETH" | "SOL";

export const DENOMS: { key: DenomKey; id: number | null; sym: string; name: string }[] = [
  { key: "USD", id: null, sym: "$", name: "US dollars" },
  { key: "ALGO", id: 0, sym: "Ⱥ", name: "ALGO" },
  { key: "FOLKS", id: 3203964481, sym: "", name: "FOLKS" },
  { key: "BTC", id: 386192725, sym: "₿", name: "Bitcoin (goBTC)" },
  { key: "ETH", id: 386195940, sym: "Ξ", name: "Ether (goETH)" },
  { key: "SOL", id: 887648583, sym: "◎", name: "Solana (Wrapped SOL)" },
];

export type Denom = {
  key: DenomKey;
  id: number | null;
  sym: string; // a prefix ($, ₿); empty means a suffix ticker (FOLKS)
  rate: number; // USD per one unit
  c1h: number | null; // its own change, to convert others' changes
  c5m: number | null;
  spark: (number | null)[] | null; // its USD closes, a minute apart
};

export const USD: Denom = { key: "USD", id: null, sym: "$", rate: 1, c1h: 0, c5m: 0, spark: null };

function sumOf(state: Pick<LiveState, "algo" | "assets">, id: number): AssetSum | null | undefined {
  return id === 0 ? state.algo : state.assets[id];
}

export function makeDenom(key: DenomKey, a: AssetSum | null | undefined, algoUsd: number | null): Denom {
  const def = DENOMS.find((d) => d.key === key);
  if (!def || def.id == null) return USD;
  const rate = def.id === 0 ? algoUsd : a?.p;
  if (!rate || !isFinite(rate)) return USD;
  return { key, id: def.id, sym: def.sym, rate, c1h: a?.c1h ?? null, c5m: a?.c5m ?? null, spark: a?.spark ?? null };
}

/** Is there a price to convert by (for the switcher's disabled state)? */
export function hasRate(state: Pick<LiveState, "algo" | "assets" | "algoUsd">, key: DenomKey): boolean {
  const def = DENOMS.find((d) => d.key === key);
  if (!def || def.id == null) return true;
  return def.id === 0 ? !!state.algoUsd : !!state.assets[def.id]?.p;
}

export function useDenom(): Denom {
  const key = usePrefs().denom;
  const id = DENOMS.find((d) => d.key === key)?.id ?? null;
  const algoUsd = useLive((s) => s.algoUsd);
  const a = useLive((s) => (id == null ? null : sumOf(s, id)));
  return useMemo(() => makeDenom(key, a, algoUsd), [key, a, algoUsd]);
}

/** The same, outside React (canvas drawing, toasts). */
export function currentDenom(): Denom {
  const key = getPrefs().denom;
  const id = DENOMS.find((d) => d.key === key)?.id ?? null;
  const s = live.state;
  return makeDenom(key, id == null ? null : sumOf(s, id), s.algoUsd);
}

export function inDenom(d: Denom, usd: number | null | undefined): number | null {
  return usd == null || !isFinite(usd) ? null : usd / d.rate;
}

/** A change in USD terms, as a change in the denomination's terms. */
export function chg(d: Denom, c: number | null | undefined, window: "1h" | "5m" = "1h"): number | null {
  if (c == null || !isFinite(c)) return null;
  if (d.key === "USD") return c;
  const own = window === "1h" ? d.c1h : d.c5m;
  if (own == null) return null;
  return (1 + c) / (1 + own) - 1;
}

export function sparkIn(d: Denom, spark: (number | null)[]): (number | null)[] {
  if (d.key === "USD") return spark;
  const ds = d.spark;
  if (!ds) return spark.map(() => null);
  // Both are the last 60 minutes, oldest first.
  const off = ds.length - spark.length;
  return spark.map((v, i) => {
    const r = ds[i + off];
    return v == null || r == null || !r ? null : v / r;
  });
}

function withSym(d: Denom, num: string): string {
  if (num.startsWith("−")) return d.sym ? `−${d.sym}${num.slice(1)}` : `${num} ${d.key}`;
  return d.sym ? `${d.sym}${num}` : `${num} ${d.key}`;
}

/** A price (one unit of an asset) in the denomination. */
export function fmtPx(d: Denom, usd: number | null | undefined): string {
  if (d.key === "USD") return fmtPrice(usd);
  const p = inDenom(d, usd);
  if (p == null) return "—";
  if (p >= 1000) return withSym(d, Math.round(p).toLocaleString("en-US"));
  if (p >= 1) return withSym(d, p.toFixed(p >= 100 ? 2 : 3));
  return withSym(d, smallNumber(p, 4));
}

/** An amount of money (volume, a trade's value) in the denomination. */
export function fmtVal(d: Denom, usd: number | null | undefined): string {
  if (d.key === "USD") return fmtUsd(usd);
  const v = inDenom(d, usd);
  if (v == null) return d.sym ? `${d.sym}—` : "—";
  return withSym(d, fmtAmount(v));
}
