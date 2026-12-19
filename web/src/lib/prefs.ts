"use client";

import { useSyncExternalStore } from "react";
import type { ChartKind } from "./chart/candles";
import type { DenomKey } from "./denom";

export type Prefs = {
  v: number; // the saved prefs' version (VERSION)
  hideBots: boolean;
  minUsd: number;
  sound: boolean;
  theme: "dark" | "light";
  focus: number | null; // asset id the tape and pond focus on
  events: boolean; // transfers, liquidations and stakes in the tape
  denom: DenomKey; // what prices and values are shown in
  pondSize: "vol" | "move"; // bubble area: volume, or the size of the move
  pondPeriod: "1h" | "24h" | "1w"; // the period whose volume and move size and color the bubbles
  pondCount: number; // how many bubbles
  chartKind: ChartKind; // a coin page's chart
  chartLog: boolean; // its price axis on a log scale
  chartInd: string[]; // its indicators and panes (see PriceChart's IND)
  chartHidden: string[]; // indicators kept but hidden (the legend's eye)
  chartParams: Record<string, number>; // their settings (indicators.ts cleanParams)
  chartTc: Record<string, Record<string, number | string | boolean>>; // imported indicators' settings, by id (tc.ts cleanTc)
  chartMagnet: boolean; // drawing points snap to the candles' open, high, low, close
  chartHideDraw: boolean; // drawings hidden (kept)
  chartDrawPick: Record<string, string>; // the tool each drawing-toolbar group shows, as last picked from its menu
  chartRange: string | null; // the last range picked (1D…), and candle size
  chartIv: string | null;
};

// 2 (2026-12-19): everyone starts on dark once; a light theme saved before
// this counts no more (app/layout.tsx's first-paint script reads it too).
export const PREFS_VERSION = 2;

const DEFAULTS: Prefs = {
  v: PREFS_VERSION,
  hideBots: false,
  minUsd: 0,
  sound: false,
  theme: "dark",
  focus: null,
  events: true,
  denom: "USD",
  pondSize: "vol",
  pondPeriod: "1h",
  pondCount: 50,
  chartKind: "candles",
  chartLog: false,
  chartInd: ["vol", "hl"],
  chartHidden: [],
  chartParams: {},
  chartTc: {},
  chartMagnet: false,
  chartHideDraw: false,
  chartDrawPick: {},
  chartRange: null,
  chartIv: null,
};
const focusListeners = new Set<(focus: number | null) => void>();

/** Hears focus changes (the store tells the server what's being watched). */
export function onFocus(l: (focus: number | null) => void) {
  focusListeners.add(l);
  return () => {
    focusListeners.delete(l);
  };
}
const KEY = "adx.prefs";

let state: Prefs = DEFAULTS;
let loaded = false;
const listeners = new Set<() => void>();

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (saved.v !== PREFS_VERSION) delete saved.theme;
    state = { ...DEFAULTS, ...saved, focus: null, v: PREFS_VERSION };
  } catch {
    state = DEFAULTS;
  }
}

export function setPrefs(patch: Partial<Prefs>) {
  load();
  const was = state.focus;
  state = { ...state, ...patch };
  if (state.focus !== was) focusListeners.forEach((l) => l(state.focus));
  const { focus: _f, ...keep } = state;
  try {
    localStorage.setItem(KEY, JSON.stringify(keep));
  } catch {}
  listeners.forEach((l) => l());
}

export function getPrefs(): Prefs {
  load();
  return state;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, getPrefs, () => DEFAULTS);
}
