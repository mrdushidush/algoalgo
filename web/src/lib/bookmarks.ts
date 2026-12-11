"use client";

// Bookmarks: markets the visitor keeps, in lists they name (Watchlist,
// Stocks, Memes…), kept in this browser's localStorage and shown in the side
// panel (components/Bookmarks.tsx). A bookmark is a market's key (an
// Algorand asset id, or hl:BTC for a Hyperliquid market, lib/market.ts) and,
// for a pair, the coin it's priced in: 386195940 in btc is ETH/BTC.
// Another tab's changes arrive through the storage event.

import { useSyncExternalStore } from "react";
import { isUnit, type Unit } from "./chart/fmt";
import { parseMarket, type MarketKey } from "./market";

export type Mark = { k: MarketKey; q?: Unit };
export type BList = { id: string; name: string; items: Mark[] };
export type Bookmarks = { lists: BList[]; active: string; open: boolean };

const KEY = "adx.bookmarks";
const MAX_LISTS = 50;
const MAX_ITEMS = 300;
export const MAX_NAME = 40;

const FIRST: BList = { id: "main", name: "Watchlist", items: [] };
const DEFAULTS: Bookmarks = { lists: [FIRST], active: FIRST.id, open: false };

/** One bookmark's identity: the market and what it's priced in. */
export const markId = (m: Mark) => (m.q ? `${m.k}|${m.q}` : m.k);
export const sameMark = (a: Mark, b: Mark) => markId(a) === markId(b);

/** A bookmark as it's kept: no pair in US dollars, none for Hyperliquid's. */
export function mark(k: MarketKey, q?: string | null): Mark {
  return isUnit(q) && q !== "usd" && !k.startsWith("hl:") ? { k, q } : { k };
}

let state: Bookmarks = DEFAULTS;
let loaded = false;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Whatever was stored, as far as it still makes sense. */
function clean(raw: unknown): Bookmarks {
  const r = (raw ?? {}) as Partial<Bookmarks>;
  const seenIds = new Set<string>();
  const lists: BList[] = [];
  for (const l of Array.isArray(r.lists) ? r.lists.slice(0, MAX_LISTS) : []) {
    if (!l || typeof l.id !== "string" || !l.id || seenIds.has(l.id)) continue;
    seenIds.add(l.id);
    const seen = new Set<string>();
    const items: Mark[] = [];
    for (const it of Array.isArray(l.items) ? l.items : []) {
      const k = parseMarket(it?.k);
      if (k == null) continue;
      const m = mark(k, it.q);
      if (seen.has(markId(m)) || items.length >= MAX_ITEMS) continue;
      seen.add(markId(m));
      items.push(m);
    }
    const name = typeof l.name === "string" ? l.name.trim().slice(0, MAX_NAME) : "";
    lists.push({ id: l.id, name: name || "Untitled", items });
  }
  if (!lists.length) lists.push(FIRST);
  const active = lists.some((l) => l.id === r.active) ? (r.active as string) : lists[0].id;
  return { lists, active, open: r.open === true };
}

function load() {
  if (loaded || typeof window === "undefined") return;
  loaded = true;
  try {
    state = clean(JSON.parse(localStorage.getItem(KEY) || "null"));
  } catch {
    state = DEFAULTS;
  }
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    try {
      state = clean(JSON.parse(e.newValue || "null"));
    } catch {
      state = DEFAULTS;
    }
    emit();
  });
}

function save(next: Bookmarks) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
  emit();
}

export function getBookmarks(): Bookmarks {
  load();
  return state;
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useBookmarks(): Bookmarks {
  return useSyncExternalStore(subscribe, getBookmarks, () => DEFAULTS);
}

const editList = (id: string, fn: (l: BList) => BList) => {
  const s = getBookmarks();
  save({ ...s, lists: s.lists.map((l) => (l.id === id ? fn(l) : l)) });
};

export const inList = (l: BList, m: Mark) => l.items.some((x) => sameMark(x, m));

/** Adds the bookmark to the list (at the end), or takes it out. */
export function toggleMark(listId: string, m: Mark) {
  editList(listId, (l) =>
    inList(l, m) ? { ...l, items: l.items.filter((x) => !sameMark(x, m)) } : l.items.length >= MAX_ITEMS ? l : { ...l, items: [...l.items, m] },
  );
}

export function removeMark(listId: string, m: Mark) {
  editList(listId, (l) => ({ ...l, items: l.items.filter((x) => !sameMark(x, m)) }));
}

/** Moves a list's bookmark from one place to another (drag to reorder). */
export function moveMark(listId: string, from: number, to: number) {
  editList(listId, (l) => {
    if (from === to || from < 0 || from >= l.items.length) return l;
    const items = [...l.items];
    const [it] = items.splice(from, 1);
    items.splice(Math.max(0, Math.min(items.length, to)), 0, it);
    return { ...l, items };
  });
}

/** A new list, made the active one; its id (null if there are too many). */
export function addList(name: string): string | null {
  const s = getBookmarks();
  if (s.lists.length >= MAX_LISTS) return null;
  const id = `l${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const n = name.trim().slice(0, MAX_NAME) || `List ${s.lists.length + 1}`;
  save({ ...s, lists: [...s.lists, { id, name: n, items: [] }], active: id });
  return id;
}

export function renameList(id: string, name: string) {
  const n = name.trim().slice(0, MAX_NAME);
  if (n) editList(id, (l) => ({ ...l, name: n }));
}

/** Deletes a list and its bookmarks. The last list stays (emptied instead). */
export function deleteList(id: string) {
  const s = getBookmarks();
  const lists = s.lists.filter((l) => l.id !== id);
  if (!lists.length) return save({ ...s, lists: [{ ...FIRST }], active: FIRST.id });
  const at = s.lists.findIndex((l) => l.id === id);
  const active = s.active === id ? lists[Math.min(at, lists.length - 1)].id : s.active;
  save({ ...s, lists, active });
}

export function setActiveList(id: string) {
  const s = getBookmarks();
  if (s.lists.some((l) => l.id === id) && s.active !== id) save({ ...s, active: id });
}

export function setPanelOpen(open: boolean) {
  const s = getBookmarks();
  if (s.open !== open) save({ ...s, open });
}

export const activeList = (s: Bookmarks): BList => s.lists.find((l) => l.id === s.active) ?? s.lists[0];
