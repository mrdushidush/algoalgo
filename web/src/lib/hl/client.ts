// Hyperliquid's public API, straight from the visitor's browser (it allows
// any origin): candles, live candles and mid prices over one websocket, and
// the list of its markets. No key; each visitor's own IP has its own
// budget (1200 weight a minute). Nothing goes through a server of ours.

import { useSyncExternalStore } from "react";
import type { Candle } from "../chart/candles";
import { CRYPTO_TOP, OTHER, US_TOP } from "./lists";

const INFO = "https://api.hyperliquid.xyz/info";
const WS_URL = "wss://api.hyperliquid.xyz/ws";

/** Hyperliquid keeps the newest 5000 candles of each interval, no more. */
export const HL_KEEP = 5000;

/** Hyperliquid's name for each of the chart's intervals (all native). */
export const HL_INTERVAL: Record<number, string> = { 60: "1m", 300: "5m", 900: "15m", 3600: "1h", 14400: "4h", 86400: "1d" };

export async function info<T>(body: object, signal?: AbortSignal): Promise<T> {
  const res = await fetch(INFO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok) throw new Error(res.status === 429 ? "Hyperliquid says too many requests, a moment" : `Hyperliquid said ${res.status}`);
  return res.json() as Promise<T>;
}

type HlCandle = { t: number; T: number; s: string; i: string; o: string; h: string; l: string; c: string; v: string; n: number };

/** Hyperliquid's candle as ours: seconds, numbers, and volume in USD
 * (it counts coins or shares; times the candle's typical price). */
export function toCandle(k: HlCandle): Candle {
  const o = +k.o, h = +k.h, l = +k.l, c = +k.c;
  return { t: Math.floor(k.t / 1000), o, h, l, c, v: (+k.v * (h + l + c)) / 3, n: k.n };
}

/** The candles of [start, end) (seconds) that Hyperliquid still keeps. */
export async function hlCandles(coin: string, base: number, start: number, end: number, signal?: AbortSignal): Promise<Candle[]> {
  const interval = HL_INTERVAL[base];
  if (!interval) throw new Error(`no ${base}s candles on Hyperliquid`);
  const rows = await info<HlCandle[]>({ type: "candleSnapshot", req: { coin, interval, startTime: start * 1000, endTime: end * 1000 - 1 } }, signal);
  return rows.map(toCandle).filter((c) => c.t >= start && c.t < end);
}

// --- one websocket for every subscription on the page ---

export type HlStatus = "connecting" | "live" | "offline";
type Handler = (data: unknown) => void;
type Sub = { msg: object; handlers: Set<Handler> };

class HlSocket {
  private ws: WebSocket | null = null;
  private subs = new Map<string, Sub>();
  private retry = 0;
  private reopen: ReturnType<typeof setTimeout> | undefined;
  private ping: ReturnType<typeof setInterval> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  status: HlStatus = "offline";
  private listeners = new Set<() => void>();

  onStatus(l: () => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  private setStatus(s: HlStatus) {
    if (s === this.status) return;
    this.status = s;
    this.listeners.forEach((l) => l());
  }

  /** Calls `fn` with each message of the subscription until the returned function is called. */
  subscribe(subscription: Record<string, string>, fn: Handler): () => void {
    const key = subKey(subscription);
    let s = this.subs.get(key);
    if (!s) {
      s = { msg: subscription, handlers: new Set() };
      this.subs.set(key, s);
      this.send({ method: "subscribe", subscription });
    }
    s.handlers.add(fn);
    clearTimeout(this.idle);
    this.open();
    return () => {
      const cur = this.subs.get(key);
      if (!cur) return;
      cur.handlers.delete(fn);
      if (cur.handlers.size) return;
      this.subs.delete(key);
      this.send({ method: "unsubscribe", subscription });
      // Nothing left to follow: close after a while (a new chart may want it back).
      if (!this.subs.size) this.idle = setTimeout(() => this.close(), 30_000);
    };
  }

  private send(m: object) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private open() {
    if (this.ws || typeof WebSocket === "undefined") return;
    clearTimeout(this.reopen);
    this.setStatus("connecting");
    const ws = new WebSocket(WS_URL);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setStatus("live");
      for (const s of this.subs.values()) this.send({ method: "subscribe", subscription: s.msg });
      // Hyperliquid drops a connection that's silent for a minute.
      this.ping = setInterval(() => this.send({ method: "ping" }), 30_000);
    };
    ws.onmessage = (e) => {
      let m: { channel?: string; data?: Record<string, unknown> };
      try {
        m = JSON.parse(e.data as string);
      } catch {
        return;
      }
      const d = m.data;
      if (!d) return;
      let key: string | null = null;
      if (m.channel === "candle") key = subKey({ type: "candle", coin: String(d.s), interval: String(d.i) });
      else if (m.channel === "allMids") key = subKey(d.dex ? { type: "allMids", dex: String(d.dex) } : { type: "allMids" });
      else if (m.channel === "activeAssetCtx") key = subKey({ type: "activeAssetCtx", coin: String(d.coin) });
      else if (m.channel === "trades" && Array.isArray(d) && d.length) key = subKey({ type: "trades", coin: String((d[0] as { coin: unknown }).coin) });
      const s = key ? this.subs.get(key) : undefined;
      s?.handlers.forEach((h) => {
        try {
          h(d);
        } catch (err) {
          console.error("[hl] a feed handler failed", err);
        }
      });
    };
    ws.onclose = () => {
      clearInterval(this.ping);
      this.ws = null;
      if (!this.subs.size) {
        this.setStatus("offline");
        return;
      }
      // Back after 1, 2, 4 … 30 s, every subscription sent again on open.
      this.setStatus("connecting");
      const wait = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.reopen = setTimeout(() => this.open(), wait);
    };
    ws.onerror = () => ws.close();
  }

  private close() {
    if (this.subs.size) return;
    clearInterval(this.ping);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setStatus("offline");
  }
}

function subKey(s: Record<string, string>): string {
  return Object.keys(s)
    .sort()
    .map((k) => `${k}=${s[k]}`)
    .join("&");
}

export const hlSocket = new HlSocket();

export function useHlStatus(): HlStatus {
  return useSyncExternalStore(
    (l) => hlSocket.onStatus(l),
    () => hlSocket.status,
    () => "offline",
  );
}

/** Each update of the coin's current candle at `base`, as it trades. */
export function followCandles(coin: string, base: number, fn: (c: Candle) => void): () => void {
  const interval = HL_INTERVAL[base];
  if (!interval) return () => {};
  return hlSocket.subscribe({ type: "candle", coin, interval }, (d) => fn(toCandle(d as HlCandle)));
}

// --- prices: the mid now, and 24 hours ago ---

/** A market now: mid price, the price 24 hours ago, 24h volume (USD),
 * open interest (USD) and the hourly funding rate (null until known). */
export type Tick = { px: number | null; prev: number | null; vol: number; oi?: number; funding?: number };
const ticks = new Map<string, Tick>();
const tickListeners = new Set<() => void>();
const emitTicks = () => tickListeners.forEach((l) => l());

function setTick(coin: string, t: Partial<Tick>) {
  const was = ticks.get(coin) ?? { px: null, prev: null, vol: 0 };
  const next = { ...was, ...t };
  const same = next.px === was.px && next.prev === was.prev && next.vol === was.vol && next.oi === was.oi && next.funding === was.funding;
  if (same && ticks.has(coin)) return false;
  ticks.set(coin, next);
  return true;
}

export function getTick(coin: string): Tick | undefined {
  return ticks.get(coin);
}

export function onTicks(l: () => void): () => void {
  tickListeners.add(l);
  return () => tickListeners.delete(l);
}

export function useTick(coin: string | null): Tick | undefined {
  return useSyncExternalStore(
    onTicks,
    () => (coin ? ticks.get(coin) : undefined),
    () => undefined,
  );
}

/** The dex of a coin: "" for Hyperliquid's own, "xyz" for "xyz:AAPL". */
export const dexOf = (coin: string) => (coin.includes(":") ? coin.split(":")[0] : "");

const midsFollowed = new Map<string, () => void>();
const midsUsers = new Map<string, number>();

/** Live mids of every market on a dex (refcounted), and 24h-ago prices from
 * the market list, refreshed every 5 minutes while followed. */
export function followMids(dex: string): () => void {
  midsUsers.set(dex, (midsUsers.get(dex) ?? 0) + 1);
  if (!midsFollowed.has(dex)) {
    const off = hlSocket.subscribe(dex ? { type: "allMids", dex } : { type: "allMids" }, (d) => {
      const mids = (d as { mids?: Record<string, string> }).mids ?? {};
      let changed = false;
      for (const [coin, v] of Object.entries(mids)) {
        if (coin[0] === "#" || coin[0] === "@") continue; // outcome and spot markets
        const px = +v;
        if (isFinite(px) && px > 0) changed = setTick(coin, { px }) || changed;
      }
      if (changed) emitTicks();
    });
    const timer = setInterval(() => void loadCtxs(dex).catch(() => {}), 300_000);
    void loadCtxs(dex).catch(() => {});
    midsFollowed.set(dex, () => {
      off();
      clearInterval(timer);
    });
  }
  return () => {
    const n = (midsUsers.get(dex) ?? 1) - 1;
    midsUsers.set(dex, n);
    if (n > 0) return;
    midsFollowed.get(dex)?.();
    midsFollowed.delete(dex);
  };
}

/** One market's context, live (about once a second): its tick, without
 * following the whole dex's mids. */
export function followCtx(coin: string): () => void {
  return hlSocket.subscribe({ type: "activeAssetCtx", coin }, (d) => {
    const c = (d as { ctx?: Ctx }).ctx;
    if (c && setTick(coin, ctxTick(c))) emitTicks();
  });
}

// --- trades ---

/** A fill as the tape shows it: who took it (the aggressor) and which way. */
export type HlTrade = {
  coin: string;
  buy: boolean; // the taker bought
  px: number;
  sz: number;
  usd: number;
  time: number; // ms
  hash: string;
  tid: number;
  taker: string;
};
type RawTrade = { coin: string; side: string; px: string; sz: string; time: number; hash: string; tid: number; users?: [string, string] };

/** Every trade of a coin as it happens (the first message may repeat recent ones). */
export function followTrades(coin: string, fn: (trades: HlTrade[]) => void): () => void {
  return hlSocket.subscribe({ type: "trades", coin }, (d) => {
    const rows = (d as RawTrade[]).map((r) => {
      const px = +r.px, sz = +r.sz, buy = r.side === "B";
      return { coin: r.coin, buy, px, sz, usd: px * sz, time: r.time, hash: r.hash, tid: r.tid, taker: r.users?.[buy ? 0 : 1] ?? "" };
    });
    fn(rows.filter((t) => isFinite(t.usd) && t.usd > 0));
  });
}

// --- sparklines: a day of hourly closes, fetched gently ---

// Each candle request costs ~21 of a visitor's 1200 weight a minute: at most
// 20 at once, then one every 1.5 s, so a long list never runs into the limit.
let sparkTokens = 20;
let sparkAt = Date.now();
const sparkWaiting: (() => void)[] = [];
let sparkTimer: ReturnType<typeof setTimeout> | undefined;
function sparkTurn(): Promise<void> {
  return new Promise((go) => {
    sparkWaiting.push(go);
    pumpSparks();
  });
}
function pumpSparks() {
  const now = Date.now();
  sparkTokens = Math.min(20, sparkTokens + (now - sparkAt) / 1500);
  sparkAt = now;
  while (sparkTokens >= 1 && sparkWaiting.length) {
    sparkTokens -= 1;
    sparkWaiting.shift()!();
  }
  if (sparkWaiting.length && !sparkTimer) {
    sparkTimer = setTimeout(() => {
      sparkTimer = undefined;
      pumpSparks();
    }, 1500);
  }
}
const sparks = new Map<string, { at: number; p: Promise<number[]> }>();

/** The last 24 hourly closes of a coin (kept 10 minutes). */
export function hlSpark(coin: string): Promise<number[]> {
  const had = sparks.get(coin);
  if (had && Date.now() - had.at < 600_000) return had.p;
  const p = sparkTurn()
    .then(() => {
      const end = Math.floor(Date.now() / 1000);
      return hlCandles(coin, 3600, end - 25 * 3600, end + 3600);
    })
    .then((rows) => rows.slice(-25).map((c) => c.c));
  sparks.set(coin, { at: Date.now(), p });
  p.catch(() => sparks.delete(coin));
  return p;
}

// --- the markets ---

export type Group = "crypto" | "stock" | "index" | "metal" | "energy" | "fx" | "more";
export type HlMarket = {
  key: string; // "hl:BTC", "hl:xyz:AAPL"
  coin: string;
  ticker: string; // without the dex: "AAPL"
  name: string;
  dex: string; // "" = Hyperliquid's own
  group: Group;
  rank: number; // its place in our list, else after them
  vol: number; // 24h volume, USD
  alt: boolean; // the same ticker trades busier on another dex
};

type Universe = { name: string; isDelisted?: boolean };
type Ctx = { midPx?: string | null; markPx?: string; prevDayPx?: string; dayNtlVlm?: string; openInterest?: string; funding?: string };

/** A market's context as a tick: open interest is in coins (or shares), so times the mark. */
function ctxTick(c: Ctx): Tick {
  const px = +(c.midPx ?? c.markPx ?? NaN);
  const prev = +(c.prevDayPx ?? NaN);
  const mark = +(c.markPx ?? c.midPx ?? NaN);
  const oi = +(c.openInterest ?? NaN) * mark;
  const funding = +(c.funding ?? NaN);
  return {
    px: isFinite(px) && px > 0 ? px : null,
    prev: isFinite(prev) && prev > 0 ? prev : null,
    vol: +(c.dayNtlVlm ?? 0) || 0,
    oi: isFinite(oi) ? oi : undefined,
    funding: isFinite(funding) ? funding : undefined,
  };
}

const CRYPTO_RANK = new Map(CRYPTO_TOP.map(([s], i) => [s, i]));
const CRYPTO_NAME = new Map(CRYPTO_TOP);
const STOCK_RANK = new Map(US_TOP.map(([s], i) => [s, i]));
const STOCK_NAME = new Map(US_TOP);
const OTHER_BY = new Map(OTHER.map(([s, n, g], i) => [s, { name: n, group: g, rank: i }]));

async function metaOf(dex: string): Promise<[{ universe: Universe[] }, Ctx[]]> {
  return info(dex ? { type: "metaAndAssetCtxs", dex } : { type: "metaAndAssetCtxs" });
}

async function loadCtxs(dex: string): Promise<[Universe[], Ctx[]]> {
  const [meta, ctxs] = await metaOf(dex);
  let changed = false;
  meta.universe.forEach((u, i) => {
    const c = ctxs[i];
    if (!c || u.isDelisted) return;
    changed = setTick(u.name, ctxTick(c)) || changed;
  });
  if (changed) emitTicks();
  return [meta.universe, ctxs];
}

let catalog: Promise<HlMarket[]> | null = null;

/** Every listed perp on Hyperliquid and its HIP-3 dexes, once a visit. */
export function loadMarkets(): Promise<HlMarket[]> {
  if (catalog) return catalog;
  catalog = (async () => {
    // Hyperliquid's own markets don't wait for the list of the other dexes.
    const ctxsOf = (dex: string) => loadCtxs(dex).then((r) => ({ dex, r })).catch(() => null);
    const own = ctxsOf("");
    const dexes = await info<({ name: string } | null)[]>({ type: "perpDexs" });
    const names = dexes.filter((d): d is { name: string } => !!d?.name).map((d) => d.name);
    const lists = await Promise.all([own, ...names.map(ctxsOf)]);
    const out: HlMarket[] = [];
    for (const l of lists) {
      if (!l) continue;
      const [uni, ctxs] = l.r;
      uni.forEach((u, i) => {
        if (u.isDelisted) return;
        out.push(describe(u.name, l.dex, +(ctxs[i]?.dayNtlVlm ?? 0) || 0));
      });
    }
    // The same ticker on several dexes: the busiest is the one listed.
    const best = new Map<string, HlMarket>();
    for (const m of out) {
      if (!m.dex) continue;
      const b = best.get(m.ticker);
      if (!b || m.vol > b.vol) best.set(m.ticker, m);
    }
    for (const m of out) if (m.dex && best.get(m.ticker) !== m) m.alt = true;
    return out;
  })();
  catalog.catch(() => {
    catalog = null; // try again next time
  });
  return catalog;
}

function describe(coin: string, dex: string, vol: number): HlMarket {
  const ticker = dex ? coin.slice(dex.length + 1) : coin;
  const base: Omit<HlMarket, "group" | "rank" | "name"> = { key: `hl:${coin}`, coin, ticker, dex, vol, alt: false };
  if (!dex) {
    // kPEPE is 1,000 PEPE.
    const thousand = /^k[A-Z0-9]+$/.test(ticker) ? ticker.slice(1) : null;
    const sym = thousand ?? ticker;
    const name = CRYPTO_NAME.get(sym) ?? sym;
    return { ...base, group: "crypto", rank: CRYPTO_RANK.get(sym) ?? 1000, name: thousand ? `${name}, per 1,000` : name };
  }
  const st = STOCK_RANK.get(ticker);
  if (st != null) return { ...base, group: "stock", rank: st, name: STOCK_NAME.get(ticker)! };
  const o = OTHER_BY.get(ticker);
  if (o) return { ...base, group: o.group, rank: o.rank, name: o.name };
  return { ...base, group: "more", rank: 1000, name: ticker };
}

/** One market's entry, from the list once loaded (null until then). */
export function marketOf(list: HlMarket[] | null, coin: string): HlMarket | null {
  return list?.find((m) => m.coin === coin) ?? null;
}

/** The market a $TICKER typed in the chat names, and what its price is
 * multiplied by to be one coin's: Hyperliquid's own market of that ticker
 * first, else the busiest dex's; "$BONK" is kBONK (1,000 BONK) ÷ 1,000.
 * Case doesn't matter from 3 letters up; "$T" or "$V" must be typed in
 * capitals, so "$u" and "$m" in passing stay words. */
export function marketByTicker(list: HlMarket[], typed: string): { m: HlMarket; scale: number } | null {
  const tok = typed.toUpperCase();
  if (typed.length < 3 && typed !== tok) return null;
  const named = list.filter((m) => m.ticker.toUpperCase() === tok);
  if (named.length) {
    const place = (m: HlMarket) => (!m.dex ? 0 : m.alt ? 2 : 1);
    named.sort((a, b) => place(a) - place(b) || b.vol - a.vol);
    return { m: named[0], scale: 1 };
  }
  const k = list.find((m) => !m.dex && m.ticker === `k${tok}`);
  return k ? { m: k, scale: 1 / 1000 } : null;
}

/** A market's entry even before the list has loaded: name and group from our lists. */
export function describeCoin(coin: string): HlMarket {
  return describe(coin, dexOf(coin), getTick(coin)?.vol ?? 0);
}
