"use client";

// The pond's day and week: per asset, its USD close a day and a week ago
// and the period's swaps, volume, buys and sells, from the stored candles
// (/v1/assets/window, built at most once a minute for everyone). The live
// socket only carries the last hour. Asked while a pond is on the page,
// once a minute while the tab is visible.

import { useEffect, useSyncExternalStore } from "react";
import { API_URL } from "./store";
import type { Meta } from "./types";

export type WinKey = "day" | "week";
export type WinStat = { then: number | null; n: number; v: number; b: number; s: number };
export type WinRow = { id: number; p: number | null; pa: number | null; d: number | null; day: WinStat; week: WinStat };
export type WindowData = { ts: number; rows: Record<number, WinRow>; meta: Record<number, Meta> };
export type WindowState = { data: WindowData | null; error: boolean };

const EVERY_MS = 60_000;

let state: WindowState = { data: null, error: false };
let loadedAt = 0;
let users = 0;
let timer: ReturnType<typeof setInterval> | undefined;
let busy = false;
const subs = new Set<() => void>();

function set(next: WindowState) {
  state = next;
  for (const f of subs) f();
}

async function load() {
  if (busy || document.hidden) return;
  busy = true;
  try {
    const res = await fetch(`${API_URL}/v1/assets/window`);
    if (!res.ok) throw new Error(`the API said ${res.status}`);
    const j = (await res.json()) as { ts: number; assets: WinRow[]; meta: Record<number, Meta> };
    if (!Array.isArray(j.assets)) throw new Error("no assets");
    const rows: Record<number, WinRow> = {};
    for (const r of j.assets) rows[r.id] = r;
    loadedAt = Date.now();
    set({ data: { ts: j.ts, rows, meta: j.meta ?? {} }, error: false });
  } catch {
    set({ data: state.data, error: true }); // the last answer stays
  } finally {
    busy = false;
  }
}

function onVisible() {
  if (!document.hidden && Date.now() - loadedAt >= EVERY_MS) void load();
}

function subscribe(f: () => void) {
  subs.add(f);
  return () => subs.delete(f);
}

/** The day's and the week's numbers, kept fresh while a component using
 * them is mounted. */
export function useWindowData(): WindowState {
  useEffect(() => {
    users += 1;
    if (users === 1) {
      onVisible();
      timer = setInterval(onVisible, EVERY_MS);
      document.addEventListener("visibilitychange", onVisible);
    }
    return () => {
      users -= 1;
      if (users === 0) {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", onVisible);
      }
    };
  }, []);
  return useSyncExternalStore(subscribe, () => state, () => state);
}
