"use client";

// The live store: one websocket, the page's state, and the trade "spill".
//
// A block arrives all at once, but its trades are released one by one over
// about two seconds, so the tape and the pond move continuously instead of
// jolting every 2.8 s. Components read slices with useLive(selector) and
// re-render only when their slice changes; the pond and the sound listen to
// released trades with onTrade(). Chain events (big transfers,
// liquidations, xALGO mints and burns) spill in among the block's trades, in
// chain order, and are heard with onEvent().
//
// The socket also carries people (adx/social.py): the page says hello with
// its visitor id, tells the server which asset it focuses on and what it
// likes, and gets back who's here, who watches what, likes and donations.
// And the chat (adx/chat.py, lib/chat.ts), whose messages go to onChat().
//
// Names for addresses come with the snapshot and each block (those the server
// knows), and as "names" messages when an NFD lookup answers later.

import { useSyncExternalStore } from "react";
import { getPrefs, onFocus } from "./prefs";
import type {
  AddrName, AssetSum, BlockEvent, BlockSum, ChainEvent, Donate, Meta, Snapshot, Social, Totals, Trade,
} from "./types";
import { visitorId, watchForHuman } from "./visitor";

export type Status = "connecting" | "warming" | "live" | "offline";

export type LiveState = {
  status: Status;
  round: number;
  ts: number;
  algoUsd: number | null;
  algo: AssetSum | null;
  blocks: BlockSum[];
  trades: Trade[]; // newest first
  events: ChainEvent[]; // newest first
  assets: Record<number, AssetSum>;
  meta: Record<number, Meta>;
  totals: Totals | null;
  lastBlockAt: number; // client clock, ms
  social: Social | null;
  donate: Donate | undefined; // undefined: not heard yet; null: no donation address
  liked: ReadonlySet<number>; // what this visitor likes
  names: Record<string, AddrName>; // address -> who it is
};

const MAX_TRADES = 250;
const MAX_EVENTS = 100;
const MAX_BLOCKS = 90;
const SPILL_MS = 2200;
// Names kept: past this, the next batch starts the map afresh.
const MAX_NAMES = 5000;

const EMPTY: LiveState = {
  status: "connecting",
  round: 0,
  ts: 0,
  algoUsd: null,
  algo: null,
  blocks: [],
  trades: [],
  events: [],
  assets: {},
  meta: {},
  totals: null,
  lastBlockAt: 0,
  social: null,
  donate: undefined,
  liked: new Set(),
  names: {},
};

type Listener = () => void;
type TradeListener = (t: Trade, live: boolean) => void;
type EventListener = (e: ChainEvent, live: boolean) => void;
// The chat (lib/chat.ts): every "chat…" message, the room that comes with
// "me" as "chat-me", and "chat-offline" when the socket drops.
export type ChatEvent = { t: string; [k: string]: unknown };
type ChatListener = (e: ChatEvent) => void;
type SnapshotListener = (s: Snapshot) => void;
type Spilled = { at: number; trade?: Trade; event?: ChainEvent };

function keyed<T>(rec: Record<string, T>): Record<number, T> {
  const out: Record<number, T> = {};
  for (const k in rec) out[+k] = rec[k];
  return out;
}

class LiveStore {
  state: LiveState = EMPTY;
  private listeners = new Set<Listener>();
  private tradeListeners = new Set<TradeListener>();
  private eventListeners = new Set<EventListener>();
  private chatListeners = new Set<ChatListener>();
  private snapshotListeners = new Set<SnapshotListener>();
  private queue: Spilled[] = [];
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private retry = 0;
  private started = false;
  private url = "";
  private human = false;

  start(apiUrl: string) {
    if (this.started) return;
    this.started = true;
    this.url = apiUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/v1/live";
    this.connect();
    this.timer = setInterval(() => this.release(), 40);
    onFocus((focus) => this.send({ t: "watch", asset: focus }));
    watchForHuman(() => {
      this.human = true;
      this.send({ t: "human" });
    });
  }

  private send(msg: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** Like or unlike an asset: shown at once, then corrected by the server. */
  like(asset: number, on: boolean) {
    const liked = new Set(this.state.liked);
    if (on) liked.add(asset);
    else liked.delete(asset);
    const social = this.state.social;
    const n = Math.max(0, (social?.likes[asset] ?? 0) + (on ? 1 : -1));
    this.set({ liked, social: social && { ...social, likes: { ...social.likes, [asset]: n } } });
    this.send({ t: "like", asset, on });
  }

  /** Names from elsewhere (the coin page's trades) into the shared map. */
  addNames(names: Record<string, AddrName> | undefined) {
    const merged = this.mergeNames(names);
    if (merged) this.set({ names: merged });
  }

  /** Assets the feed hasn't named (a coin not traded this hour, opened from
   * the search or the table): their names, for its page's title. */
  addMeta(meta: Record<number, Meta> | undefined) {
    const fresh = Object.entries(meta ?? {}).filter(([id]) => !this.state.meta[+id]);
    if (fresh.length) this.set({ meta: { ...this.state.meta, ...keyed(Object.fromEntries(fresh)) } });
  }

  private mergeNames(names: Record<string, AddrName> | undefined): Record<string, AddrName> | null {
    if (!names) return null;
    const keys = Object.keys(names);
    if (!keys.length || keys.every((k) => this.state.names[k]?.name === names[k].name)) return null;
    const base = Object.keys(this.state.names).length > MAX_NAMES ? {} : this.state.names;
    return { ...base, ...names };
  }

  subscribe = (l: Listener) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  onTrade(l: TradeListener) {
    this.tradeListeners.add(l);
    return () => {
      this.tradeListeners.delete(l);
    };
  }

  onChat(l: ChatListener) {
    this.chatListeners.add(l);
    return () => {
      this.chatListeners.delete(l);
    };
  }

  /** After each snapshot (the first, and every reconnect's). */
  onSnapshotTaken(l: SnapshotListener) {
    this.snapshotListeners.add(l);
    return () => {
      this.snapshotListeners.delete(l);
    };
  }

  /** A chat message to the server; false when the socket isn't open. */
  chat(msg: ChatEvent): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  private emitChat(e: ChatEvent) {
    this.chatListeners.forEach((l) => safely(() => l(e)));
  }

  onEvent(l: EventListener) {
    this.eventListeners.add(l);
    return () => {
      this.eventListeners.delete(l);
    };
  }

  private set(patch: Partial<LiveState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }

  private connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.send({ t: "hello", vid: visitorId() });
      const focus = getPrefs().focus;
      if (focus != null) this.send({ t: "watch", asset: focus });
      if (this.human) this.send({ t: "human" });
    };
    ws.onmessage = (e) => {
      this.retry = 0;
      // One message the page can't take is skipped, not the feed.
      try {
        const ev = JSON.parse(e.data);
        if (ev.t === "snapshot") this.onSnapshot(ev as Snapshot);
        else if (ev.t === "block") this.onBlock(ev as BlockEvent);
        else if (ev.t === "social") this.set({ social: ev as Social });
        else if (ev.t === "donate") this.set({ donate: ev.donate as Donate });
        else if (ev.t === "me") {
          this.set({ liked: new Set<number>(ev.liked) });
          if (ev.chat) this.emitChat({ ...ev.chat, t: "chat-me" });
        } else if (typeof ev.t === "string" && ev.t.startsWith("chat")) this.emitChat(ev);
        else if (ev.t === "liked") this.onLiked(ev.asset, ev.on, ev.n);
        else if (ev.t === "names") this.addNames(ev.names as Record<string, AddrName>);
      } catch (err) {
        console.error("[adx] skipped a feed message", err);
      }
    };
    ws.onclose = () => {
      this.ws = null;
      this.emitChat({ t: "chat-offline" });
      this.set({ status: "offline" });
      const wait = Math.min(15000, 1000 * 2 ** this.retry++);
      setTimeout(() => this.connect(), wait);
    };
  }

  private onLiked(asset: number, on: boolean, n: number) {
    const social = this.state.social;
    const liked = new Set(this.state.liked);
    if (on) liked.add(asset);
    else liked.delete(asset);
    this.set({ liked, social: social && { ...social, likes: { ...social.likes, [asset]: n } } });
  }

  private onSnapshot(s: Snapshot) {
    this.queue = [];
    this.set({
      social: s.social ?? this.state.social,
      donate: s.donate !== undefined ? s.donate : this.state.donate,
      status: s.warming ? "warming" : "live",
      round: s.round,
      ts: s.ts,
      algoUsd: s.algoUsd,
      algo: s.algo,
      blocks: s.blocks.slice(-MAX_BLOCKS),
      trades: s.trades.slice().reverse().slice(0, MAX_TRADES),
      events: (s.events ?? []).slice().reverse().slice(0, MAX_EVENTS),
      assets: keyed(s.assets),
      meta: { ...this.state.meta, ...keyed(s.meta) },
      totals: s.totals,
      lastBlockAt: performance.now(),
      names: this.mergeNames(s.names) ?? this.state.names,
    });
    this.snapshotListeners.forEach((l) => safely(() => l(s)));
  }

  private onBlock(ev: BlockEvent) {
    const now = performance.now();
    const meta = { ...this.state.meta, ...keyed(ev.meta) };
    const assets = ev.full ? keyed(ev.assets) : { ...this.state.assets, ...keyed(ev.assets) };
    const { trades, events = [], algo, algoUsd, totals, full, meta: _m, assets: _a, t: _t, social, names: _n, ...block } = ev;
    const names = this.mergeNames(ev.names);
    this.set({
      ...(names ? { names } : {}),
      social: social ?? this.state.social,
      status: "live",
      round: ev.round,
      ts: ev.ts,
      algoUsd,
      algo,
      meta,
      assets,
      totals,
      blocks: [...this.state.blocks, block as BlockSum].slice(-MAX_BLOCKS),
      lastBlockAt: now,
    });
    // A backlog (hidden tab, slow machine) is flushed, not replayed.
    if (this.queue.length > 120) this.flush(false);
    // Trades and events in chain order (both carry the txn counter as id).
    const items: Spilled[] = [
      ...trades.map((trade): Spilled => ({ at: 0, trade })),
      ...events.map((event): Spilled => ({ at: 0, event })),
    ];
    items.sort((a, b) => (a.trade ?? a.event)!.id - (b.trade ?? b.event)!.id);
    const step = items.length ? Math.min(350, Math.max(25, SPILL_MS / items.length)) : 0;
    items.forEach((it, i) => this.queue.push({ ...it, at: now + 60 + i * step }));
  }

  private release() {
    if (!this.queue.length) return;
    const now = performance.now();
    let n = 0;
    while (n < this.queue.length && this.queue[n].at <= now) n++;
    if (!n) return;
    this.push(this.queue.splice(0, n), true);
  }

  private flush(live: boolean) {
    const due = this.queue;
    this.queue = [];
    if (due.length) this.push(due, live);
  }

  private push(due: Spilled[], live: boolean) {
    const trades = due.flatMap((q) => (q.trade ? [q.trade] : []));
    const events = due.flatMap((q) => (q.event ? [q.event] : []));
    const patch: Partial<LiveState> = {};
    if (trades.length) patch.trades = [...trades.slice().reverse(), ...this.state.trades].slice(0, MAX_TRADES);
    if (events.length) patch.events = [...events.slice().reverse(), ...this.state.events].slice(0, MAX_EVENTS);
    this.set(patch);
    for (const t of trades) this.tradeListeners.forEach((l) => safely(() => l(t, live)));
    for (const e of events) this.eventListeners.forEach((l) => safely(() => l(e, live)));
  }
}

/** A listener's error (a toast or a sound on a strange row) stays its own. */
function safely(f: () => void) {
  try {
    f();
  } catch (err) {
    console.error("[adx] a listener failed", err);
  }
}

export const live = new LiveStore();

export function useLive<T>(select: (s: LiveState) => T): T {
  return useSyncExternalStore(
    live.subscribe,
    () => select(live.state),
    () => select(EMPTY),
  );
}

// The API: NEXT_PUBLIC_API_URL if set; otherwise, in a production build, the
// page's own origin (the site's proxy serves /v1 next to the page), and in
// dev the local API. Dev only: `?api=8401` (a local port) or `?api=<url>`
// points the page at another API, e.g. the server's through an ssh tunnel.
function apiUrl(): string {
  const prod = process.env.NODE_ENV === "production";
  const fallback = process.env.NEXT_PUBLIC_API_URL
    || (prod && typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8400");
  if (typeof window === "undefined" || prod) return fallback;
  const q = new URLSearchParams(window.location.search).get("api");
  if (!q) return fallback;
  return /^\d+$/.test(q) ? `http://127.0.0.1:${q}` : q;
}

export const API_URL = apiUrl();

// Dev only: the store on window, for poking at it from the console.
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  (window as unknown as { __adx: LiveStore }).__adx = live;
}
