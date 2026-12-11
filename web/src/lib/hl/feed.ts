// A section's live trading, from the trades of its busiest markets: the
// tape's rows, the heartbeat's 3-second windows, and each trade as it lands
// (the trace's blips, the map's pings). One taker order filling against
// several makers comes as several fills with one hash: those are one row.

import { followTrades, type HlTrade } from "./client";

/** A heartbeat beat: the trading of 3 seconds. */
export const WINDOW_MS = 3000;

/** Size tiers in USD, as the Algorand tape's animals: 🐬 25k, 🦈 100k, 🐋 500k. */
export function hlTier(usd: number): number {
  return usd >= 500_000 ? 4 : usd >= 100_000 ? 3 : usd >= 25_000 ? 2 : usd >= 5_000 ? 1 : 0;
}

/** A taker's order as filled: its fills summed (px is their average). */
export type Fill = HlTrade & { key: string; n: number; tier: number; live: boolean };

export type Window = { end: number; usd: number; n: number; buyUsd: number; top: number; biggest: Fill | null };

const KEEP = 200;

export class TradeFeed {
  /** Newest first. */
  recent: Fill[] = [];
  /** Closed windows, oldest first (the last 10 minutes). */
  windows: Window[] = [];
  private cur: Window = blankWindow(0);
  private seen = new Set<number>();
  private seenOrder: number[] = [];
  private subs = new Map<string, { off: () => void; since: number }>();
  private fillListeners = new Set<(f: Fill) => void>();
  private windowListeners = new Set<(w: Window) => void>();
  private changeListeners = new Set<() => void>();
  private notify: ReturnType<typeof setTimeout> | undefined;
  private clock: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor() {
    this.tick();
  }

  /** Follow exactly these coins' trades (reopens a closed feed: React may
   * unmount and mount a component again with the same state). */
  follow(coins: string[]) {
    if (this.closed) {
      this.closed = false;
      this.tick();
    }
    const want = new Set(coins);
    for (const [c, s] of this.subs) {
      if (want.has(c)) continue;
      s.off();
      this.subs.delete(c);
    }
    for (const c of want) {
      if (this.subs.has(c)) continue;
      const since = Date.now() - 1500;
      this.subs.set(c, { since, off: followTrades(c, (ts) => this.take(ts, since)) });
    }
  }

  onFill(fn: (f: Fill) => void) {
    this.fillListeners.add(fn);
    return () => void this.fillListeners.delete(fn);
  }
  onWindow(fn: (w: Window) => void) {
    this.windowListeners.add(fn);
    return () => void this.windowListeners.delete(fn);
  }
  /** Something to re-render (at most every 250 ms). */
  onChange(fn: () => void) {
    this.changeListeners.add(fn);
    return () => void this.changeListeners.delete(fn);
  }

  close() {
    this.closed = true;
    for (const s of this.subs.values()) s.off();
    this.subs.clear();
    clearTimeout(this.clock);
    clearTimeout(this.notify);
  }

  /** The trading of the last `ms`, from the closed windows. */
  last(ms: number): { usd: number; n: number; buyUsd: number } {
    const from = Date.now() - ms;
    let usd = 0, n = 0, buyUsd = 0;
    for (const w of this.windows) {
      if (w.end <= from) continue;
      usd += w.usd;
      n += w.n;
      buyUsd += w.buyUsd;
    }
    return { usd, n, buyUsd };
  }

  private take(trades: HlTrade[], since: number) {
    if (this.closed) return;
    // One row per taker order: fills grouped by hash, coin and side.
    const groups = new Map<string, Fill>();
    for (const t of trades) {
      if (this.seen.has(t.tid)) continue;
      this.remember(t.tid);
      const key = `${t.hash}|${t.coin}|${t.buy ? "b" : "s"}`;
      const g = groups.get(key);
      if (g) {
        g.sz += t.sz;
        g.usd += t.usd;
        g.px = g.usd / g.sz;
        g.n += 1;
        g.time = Math.max(g.time, t.time);
      } else {
        groups.set(key, { ...t, key: `${key}|${t.tid}`, n: 1, tier: 0, live: t.time >= since });
      }
    }
    if (!groups.size) return;
    const fresh = [...groups.values()].sort((a, b) => b.time - a.time);
    for (const f of fresh) {
      f.tier = hlTier(f.usd);
      if (!f.live) continue;
      const w = this.cur;
      w.usd += f.usd;
      w.n += 1;
      if (f.buy) w.buyUsd += f.usd;
      if (!w.biggest || f.usd > w.biggest.usd) w.biggest = f;
      w.top = Math.max(w.top, f.tier);
      this.fillListeners.forEach((l) => l(f));
    }
    this.recent = [...fresh, ...this.recent].sort((a, b) => b.time - a.time).slice(0, KEEP);
    this.changed();
  }

  private remember(tid: number) {
    this.seen.add(tid);
    this.seenOrder.push(tid);
    if (this.seenOrder.length > 20_000) {
      for (const old of this.seenOrder.splice(0, 10_000)) this.seen.delete(old);
    }
  }

  // Windows end on the wall clock's 3-second marks.
  private tick() {
    if (this.closed) return;
    const now = Date.now();
    const end = (Math.floor(now / WINDOW_MS) + 1) * WINDOW_MS;
    this.clock = setTimeout(() => {
      const w = { ...this.cur, end };
      this.cur = blankWindow(end + WINDOW_MS);
      if (this.subs.size) {
        this.windows.push(w);
        while (this.windows.length > 200) this.windows.shift();
        this.windowListeners.forEach((l) => l(w));
        this.changed();
      }
      this.tick();
    }, end - now);
  }

  private changed() {
    if (this.notify) return;
    this.notify = setTimeout(() => {
      this.notify = undefined;
      this.changeListeners.forEach((l) => l());
    }, 250);
  }
}

function blankWindow(end: number): Window {
  return { end, usd: 0, n: 0, buyUsd: 0, top: 0, biggest: null };
}
