"use client";

// Price alerts: "tell me when FOLKS crosses Ⱥ20". Kept in this browser and
// checked against the live feed on every block, on any page of the site,
// while it's open in a tab. Nothing runs on the server, so a closed site
// can't alert. An alert fires once, when the price reaches its level from
// the side it was on when it was set, and then stays listed as fired.

import { useSyncExternalStore } from "react";
import { parseMarket, type MarketKey } from "@/lib/market";
import type { Unit } from "./fmt";

export type Alert = {
  id: string;
  asset: MarketKey; // an Algorand asset id as text, or "hl:BTC" (market.ts)
  tk: string; // the ticker when set, for the list and the notification
  unit: Unit;
  price: number;
  dir: "up" | "down"; // fires when the price rises to it, or falls to it
  at: number; // set at (unix seconds)
  fired?: { at: number; px: number };
};

const KEY = "adx.alerts";
const MAX = 100;
const EMPTY: Alert[] = [];
let state: Alert[] | null = null;
const listeners = new Set<() => void>();
const fireListeners = new Set<(a: Alert) => void>();

function valid(a: unknown): a is Alert {
  const x = a as Alert;
  return (
    !!x && typeof x.id === "string" && typeof x.asset === "string" && parseMarket(x.asset) === x.asset &&
    (x.unit === "usd" || x.unit === "algo") && isFinite(x.price) && x.price > 0 && (x.dir === "up" || x.dir === "down")
  );
}

/** Alerts kept before markets had keys name their asset by a number. */
function upgrade(a: unknown): unknown {
  const x = a as { asset?: unknown };
  return x && typeof x.asset === "number" ? { ...x, asset: String(x.asset) } : a;
}

function load(fresh = false): Alert[] {
  if (state && !fresh) return state;
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    state = Array.isArray(v) ? v.map(upgrade).filter(valid) : [];
  } catch {
    state = [];
  }
  return state;
}

function save(next: Alert[]) {
  // Past the cap, the oldest fired ones go first, then the oldest.
  if (next.length > MAX) {
    const fired = next.filter((a) => a.fired).sort((a, b) => a.fired!.at - b.fired!.at);
    const drop = new Set(fired.slice(0, next.length - MAX).map((a) => a.id));
    next = next.filter((a) => !drop.has(a.id)).slice(-MAX);
  }
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
  listeners.forEach((l) => l());
}

// Another tab set, moved or fired one.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    load(true);
    listeners.forEach((l) => l());
  });
}

export function useAlerts(): Alert[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => load(),
    () => EMPTY,
  );
}

/** An alert at `price`, given the price now (which says which way it fires).
 * Null when the price is already there. */
export function addAlert(a: { asset: MarketKey; tk: string; unit: Unit; price: number }, now: number): Alert | null {
  if (!(a.price > 0) || !isFinite(a.price) || !(now > 0) || a.price === now) return null;
  const alert: Alert = { ...a, id: Math.random().toString(36).slice(2, 10), dir: now < a.price ? "up" : "down", at: Math.floor(Date.now() / 1000) };
  save([...load(true), alert]);
  return alert;
}

/** A new level for an alert (dragged on the chart); it's armed again. */
export function moveAlert(id: string, price: number, now: number) {
  if (!(price > 0) || !isFinite(price) || price === now) return;
  save(load(true).map((a) => (a.id === id ? { ...a, price, dir: now < price ? "up" : "down", fired: undefined } : a)));
}

export function removeAlert(id: string) {
  save(load(true).filter((a) => a.id !== id));
}

export function clearFired() {
  save(load(true).filter((a) => !a.fired));
}

export function onAlertFired(l: (a: Alert) => void) {
  fireListeners.add(l);
  return () => {
    fireListeners.delete(l);
  };
}

/** Fires the alerts the prices now have reached (once each, across tabs:
 * what's stored is read fresh, so one another tab fired isn't fired again). */
export function checkAlerts(priceOf: (asset: MarketKey, unit: Unit) => number | null | undefined) {
  const all = load(true);
  const now = Math.floor(Date.now() / 1000);
  const fired: Alert[] = [];
  const next = all.map((a) => {
    if (a.fired) return a;
    const px = priceOf(a.asset, a.unit);
    if (px == null || !isFinite(px) || px <= 0) return a;
    if (a.dir === "up" ? px < a.price : px > a.price) return a;
    const f = { ...a, fired: { at: now, px } };
    fired.push(f);
    return f;
  });
  if (!fired.length) return;
  save(next);
  for (const a of fired) {
    fireListeners.forEach((l) => {
      try {
        l(a);
      } catch (err) {
        console.error("[adx] an alert listener failed", err);
      }
    });
  }
}
