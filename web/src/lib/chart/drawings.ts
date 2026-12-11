"use client";

// What a visitor draws on a coin's chart, kept in this browser per coin:
// price and time lines, trend lines and rays, Fibonacci retracements,
// rectangles, and the rest of TradeCanvas's tools (tcdraw.ts). Points are
// (time, price), so a drawing stays put across intervals and zoom; a price
// only means something in its own currency, so each drawing keeps the one it
// was drawn in and shows only there. Changes can be undone (and redone) for
// the rest of the visit.

import { useCallback, useSyncExternalStore } from "react";
import type { DrawingOptions } from "@tradecanvas/commons";
import { isUnit, type Unit } from "./fmt";

/** A point: a time (s) and a price. A tool kept to the screen holds shares of the plot instead (tcdraw.ts). */
export type Pt = { t: number; p: number };
export type { Unit };

/** A drawing's color, as a theme token, so it follows light and dark. */
export const DRAW_COLORS = ["ink", "accent", "ind1", "ind2", "up", "down"] as const;
export type DrawColor = (typeof DRAW_COLORS)[number];
export type Dash = "solid" | "dash" | "dot";

type Common = { id: string; unit: Unit; color?: DrawColor; dash?: Dash; locked?: boolean };
export type OnePointKind = "hline" | "vline";
export type TwoPointKind = "trend" | "ray" | "fib" | "rect";
export type DrawKind = OnePointKind | TwoPointKind;
export type OnePoint = Common & { kind: OnePointKind; a: Pt };
export type TwoPoint = Common & { kind: TwoPointKind; a: Pt; b: Pt };
/** One of TradeCanvas's tools (tcdraw.ts): its points, its own settings (levels, extend…), its text. */
export type TcDrawing = Common & { kind: "tc"; type: string; pts: Pt[]; opts?: DrawingOptions; text?: string };
export type Drawing = OnePoint | TwoPoint | TcDrawing;

export const isTwoPoint = (d: Drawing): d is TwoPoint => d.kind !== "hline" && d.kind !== "vline" && d.kind !== "tc";
export const isTc = (d: Drawing): d is TcDrawing => d.kind === "tc";

/** Most points a drawing keeps (a freehand stroke is thinned to stay under it). */
export const MAX_POINTS = 2000;

/** Fibonacci levels, as TradingView draws them: 1 at the first point, 0 at the second. */
export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
export const fibPrice = (a: Pt, b: Pt, k: number) => b.p + (a.p - b.p) * k;

const KEY = "adx.drawings";
const MAX_PER_COIN = 80;
const MAX_COINS = 200;
const MAX_UNDO = 100;

type All = Record<string, Drawing[]>;
let state: All | null = null;
const listeners = new Set<() => void>();
const EMPTY: Drawing[] = [];
// Undo and redo, per coin, for this visit.
const past = new Map<string, Drawing[][]>();
const future = new Map<string, Drawing[][]>();
// The merge key of each coin's last change (see set).
const merged = new Map<string, string>();

function load(): All {
  if (state) return state;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}");
    state = v && typeof v === "object" && !Array.isArray(v) ? (v as All) : {};
  } catch {
    state = {};
  }
  return state;
}

function save(next: All) {
  // The oldest-touched coins go first past the cap (keys keep insertion order).
  const keys = Object.keys(next);
  if (keys.length > MAX_COINS) for (const k of keys.slice(0, keys.length - MAX_COINS)) delete next[k];
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
  listeners.forEach((l) => l());
}

const ONE = new Set(["hline", "vline"]);
const TWO = new Set(["trend", "ray", "fib", "rect"]);

function valid(d: unknown): d is Drawing {
  const x = d as TwoPoint;
  const pt = (p: Pt | undefined) => !!p && isFinite(p.t) && isFinite(p.p) && p.p > 0;
  if (!x || !isUnit(x.unit)) return false;
  if ((x as Drawing).kind === "tc") {
    // Shares of the plot can be 0: only finite here; a tool we don't have is skipped when drawn.
    const t = d as TcDrawing;
    return typeof t.type === "string" && Array.isArray(t.pts) && t.pts.length > 0 && t.pts.length <= MAX_POINTS
      && t.pts.every((p) => !!p && isFinite(p.t) && isFinite(p.p));
  }
  return ONE.has(x.kind) ? pt(x.a) : TWO.has(x.kind) && pt(x.a) && pt(x.b);
}

function write(asset: string, next: Drawing[]) {
  const all = { ...load() };
  delete all[asset];
  if (next.length) all[asset] = next.slice(-MAX_PER_COIN);
  save(all);
}

function current(asset: string): Drawing[] {
  return (load()[asset] ?? []).filter(valid);
}

/** The drawings on one market's chart: its key (market.ts) keeps them. */
export function useDrawings(asset: string) {
  const key = asset;
  const list = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => {
      const v = load()[key];
      return Array.isArray(v) ? v : EMPTY;
    },
    () => EMPTY,
  );

  /** A change, one undo step; changes in a row with the same `merge` (typing a text) are one step together. */
  const set = useCallback(
    (fn: (was: Drawing[]) => Drawing[], merge?: string) => {
      const was = current(key);
      const next = fn(was);
      if (next === was) return;
      if (!merge || merged.get(key) !== merge || !past.get(key)?.length) {
        const p = past.get(key) ?? [];
        p.push(was);
        if (p.length > MAX_UNDO) p.shift();
        past.set(key, p);
      }
      if (merge) merged.set(key, merge);
      else merged.delete(key);
      future.delete(key);
      write(key, next);
    },
    [key],
  );

  const undo = useCallback(() => {
    const prev = past.get(key)?.pop();
    if (!prev) return false;
    merged.delete(key);
    const f = future.get(key) ?? [];
    f.push(current(key));
    future.set(key, f);
    write(key, prev);
    return true;
  }, [key]);

  const redo = useCallback(() => {
    const next = future.get(key)?.pop();
    if (!next) return false;
    merged.delete(key);
    const p = past.get(key) ?? [];
    p.push(current(key));
    past.set(key, p);
    write(key, next);
    return true;
  }, [key]);

  return {
    list: list.filter(valid),
    set,
    undo,
    redo,
    canUndo: (past.get(key)?.length ?? 0) > 0,
    canRedo: (future.get(key)?.length ?? 0) > 0,
  };
}

export function newId(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Distance from (px, py) to the segment (ax, ay)–(bx, by), in pixels. */
export function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const k = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
  return Math.hypot(px - (ax + k * dx), py - (ay + k * dy));
}
