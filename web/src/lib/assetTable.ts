"use client";

// The asset table's data: every asset in a known pool, with its price now
// and an hour, a day and a week ago, volume and swaps over those, TVL,
// market cap and FDV, all in USD (/v1/assets/table, rebuilt once a minute
// for everyone), and each one's week as a line (/v1/assets/sparks, a close
// every 4 hours, rebuilt every 5 minutes). Asked while a table is on the
// page and the tab is visible.

import { useEffect, useSyncExternalStore } from "react";
import { API_URL } from "./store";
import type { Meta } from "./types";

export type TableRow = {
  id: number;
  rank: number; // by TVL
  p: number | null; // USD
  pa: number | null; // ALGO
  conf: number; // 0..1: how deep the pool behind its price is
  then: [number | null, number | null, number | null]; // USD closes 1h, 1d, 7d ago
  v: [number, number, number]; // volume USD over 1h, 1d, 7d
  n: [number, number, number]; // swaps
  tvl: number | null; // its pools' value, USD
  mc: number | null; // circulating supply × price; null: unknown or past 1000× TVL
  fdv: number | null; // total supply × price; null: past 1000× TVL
  circ: number | null; // whole units outside its reserve
  supply: number | null; // whole units
  created: number | null; // unix s; null: not known yet
};

export type TableData = { ts: number; algoUsd: number | null; rows: TableRow[]; meta: Record<number, Meta> };
export type SparkData = { start: number; step: number; lines: Record<number, (number | null)[]> };

type Feed<T> = { data: T | null; error: boolean };

/** One JSON resource, fetched again every `everyMs` while used and visible. */
function poller<T>(path: string, everyMs: number, parse: (j: unknown) => T) {
  let state: Feed<T> = { data: null, error: false };
  let loadedAt = 0;
  let users = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let busy = false;
  const subs = new Set<() => void>();

  const set = (next: Feed<T>) => {
    state = next;
    for (const f of subs) f();
  };
  const load = async () => {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const res = await fetch(`${API_URL}${path}`);
      if (!res.ok) throw new Error(`the API said ${res.status}`);
      const data = parse(await res.json());
      loadedAt = Date.now();
      set({ data, error: false });
    } catch {
      set({ data: state.data, error: true }); // the last answer stays
    } finally {
      busy = false;
    }
  };
  const onVisible = () => {
    if (!document.hidden && Date.now() - loadedAt >= everyMs) void load();
  };
  const subscribe = (f: () => void) => {
    subs.add(f);
    return () => void subs.delete(f);
  };

  /** The data, kept fresh while a component that uses it (on) is mounted. */
  return function use(on: boolean): Feed<T> & { retry: () => void } {
    useEffect(() => {
      if (!on) return;
      users += 1;
      if (users === 1) {
        onVisible();
        timer = setInterval(onVisible, Math.min(everyMs, 60_000));
        document.addEventListener("visibilitychange", onVisible);
      }
      return () => {
        users -= 1;
        if (users === 0) {
          clearInterval(timer);
          document.removeEventListener("visibilitychange", onVisible);
        }
      };
    }, [on]);
    const s = useSyncExternalStore(subscribe, () => state, () => state);
    return { ...s, retry: () => void load() };
  };
}

export const useAssetTable = poller<TableData>("/v1/assets/table", 60_000, (j) => {
  const o = j as { ts: number; algo_usd: number | null; assets: TableRow[]; meta: Record<number, Meta> };
  if (!Array.isArray(o.assets)) throw new Error("no assets");
  return { ts: o.ts, algoUsd: o.algo_usd, rows: o.assets, meta: o.meta ?? {} };
});

export const useSparks = poller<SparkData>("/v1/assets/sparks", 300_000, (j) => {
  const o = j as { start: number; step: number; sparks: Record<number, (number | null)[]> };
  if (typeof o.sparks !== "object" || o.sparks == null) throw new Error("no lines");
  return { start: o.start, step: o.step, lines: o.sparks };
});
