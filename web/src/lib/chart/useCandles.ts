"use client";

// A market's candles for the chart, fetched in pages as the view needs
// them: first the newest page, then older ones while the visitor pans or
// zooms back, never before the market's first day with data. The newest
// candles are asked again every minute (every 5 for the hourly and daily
// ones); a Hyperliquid market's current candle also comes live over its
// websocket. What's loaded is kept per market, currency and base interval
// for the visit, so switching 5m ↔ 15m (both from 5m) or back costs nothing.
//
// Two sources:
// - AlgoAlgo's API for an Algorand asset: 1m, 5m, 1h and 1d (15m and 4h are
//   summed here), 1000 a request, from 2026-06-09, its first stored day.
// - Hyperliquid for "hl:" markets: all six intervals native, but only the
//   newest 5000 of each (1m reaches back ~3.5 days, 1h ~7 months, 1d years).

import { useEffect, useMemo, useRef, useState } from "react";
import { API_URL } from "@/lib/store";
import { HL_KEEP, followCandles, hlCandles } from "@/lib/hl/client";
import { hlCoin, isHl, type MarketKey } from "@/lib/market";
import { aggregate, apiInterval, mergeCandles, type Candle } from "./candles";
import { unitParam, type Unit } from "./fmt";

/** AlgoAlgo's history begins 2026-06-09 14:12 UTC (rounds before 2026-12-03 17:30 UTC were
 * rebuilt from an indexer's records): nothing to ask for before that day. */
export const DATA_START = Date.UTC(2026, 5, 9) / 1000;

/** The most candles one request returns. */
const maxPage = (sym: MarketKey) => (isHl(sym) ? HL_KEEP : 1000);

/** The base interval a candle size is fetched at: Hyperliquid has all six. */
export function baseFor(sym: MarketKey, iv: { step: number; base: number }): number {
  return isHl(sym) ? iv.step : iv.base;
}

/** The oldest time a market can have `base` candles from: AlgoAlgo's
 * storage start, or the start of the 5000 Hyperliquid keeps. */
export function windowStart(sym: MarketKey, base: number): number {
  if (!isHl(sym)) return DATA_START;
  return (Math.floor(Date.now() / 1000 / base) - (HL_KEEP - 1)) * base;
}

async function fetchPage(sym: MarketKey, unit: Unit, base: number, start: number, end: number, signal?: AbortSignal): Promise<Candle[]> {
  if (isHl(sym)) return hlCandles(hlCoin(sym), base, start, end, signal);
  const j = (await getJson(`${API_URL}/v1/assets/${sym}/candles?interval=${apiInterval(base)}&start=${start}&end=${end}&denom=${unitParam(unit)}`, signal)) as { candles: Candle[] };
  return j.candles ?? [];
}

export type { Unit };

export type CandleLoad = {
  key: string;
  raw: Candle[]; // base candles, real ones only, oldest first
  from: number; // loaded from here (inclusive)...
  to: number; // ...up to here (exclusive)
  state: "loading" | "ok" | "error";
  msg?: string;
};

const cache = new Map<string, CandleLoad>();
// The market's first day with any candle: its first 1d candle.
const floors = new Map<MarketKey, number | Promise<number>>();

async function getJson(url: string, signal?: AbortSignal) {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(
      res.status === 503 ? "the chart's database is busy or off" : res.status === 429 ? "too many requests, a moment" : `the API said ${res.status}`,
    );
  }
  return res.json();
}

function floorOf(sym: MarketKey): number | Promise<number> {
  const known = floors.get(sym);
  if (known != null) return known;
  const end = (Math.floor(Date.now() / 86_400_000) + 1) * 86400;
  const from = windowStart(sym, 86400);
  const p = fetchPage(sym, "usd", 86400, from, end)
    .then((rows) => {
      const t = rows[0]?.t ?? end; // no candle at all: nothing to page back to
      floors.set(sym, t);
      return t;
    })
    .catch(() => {
      floors.delete(sym); // ask again next time
      return from;
    });
  floors.set(sym, p);
  return p;
}

/** The market's first day with data, once known (until then the oldest it could have). */
export function useFloor(sym: MarketKey): number {
  const [f, setF] = useState(() => {
    const v = floors.get(sym);
    return typeof v === "number" ? v : windowStart(sym, 86400);
  });
  useEffect(() => {
    let dead = false;
    Promise.resolve(floorOf(sym)).then((t) => !dead && setF(t));
    return () => {
      dead = true;
    };
  }, [sym]);
  return f;
}

const blank = (key: string): CandleLoad => ({ key, raw: [], from: 0, to: 0, state: "loading" });

/**
 * The candles at `step` (summed from `base`), loaded at least back to
 * `wantFrom` where there is data. Real candles only: no gap filling.
 */
export function useCandles(sym: MarketKey, unit: Unit, base: number, step: number, wantFrom: number, floor: number) {
  const key = `${sym}|${unit}|${base}`;
  const [load, setLoad] = useState<CandleLoad>(() => cache.get(key) ?? blank(key));
  const busy = useRef(false);
  const failedAt = useRef(0);
  const [kick, setKick] = useState(0);
  const cur = load.key === key ? load : cache.get(key) ?? blank(key);

  const put = (l: CandleLoad) => {
    cache.set(l.key, l);
    setLoad((was) => (was.key === l.key ? l : was));
  };

  // Pages start on a `step` boundary, so a summed candle is never cut in
  // half, and hold whole steps: at most MAX_PAGE base candles.
  const ratio = Math.max(1, Math.round(step / base));
  const pageSecs = Math.floor(maxPage(sym) / ratio) * step;
  const lowest = Math.max(floor, windowStart(sym, base));

  // The newest candles: at once, then on a timer.
  useEffect(() => {
    let dead = false;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let fails = 0;
    const tick = async () => {
      clearTimeout(timer);
      const every = base <= 300 ? 60_000 : 300_000;
      const was = cache.get(key);
      if (!document.hidden || !was?.raw.length) {
        const end = (Math.floor(Date.now() / 1000 / base) + 1) * base;
        const oldest = Math.ceil((end - pageSecs) / step) * step;
        // From a little before where the last ask ended (its last buckets
        // may have moved since). Hidden longer than a page: start over.
        const resume = was?.state === "ok" ? Math.floor((was.to - 2 * step) / step) * step : -Infinity;
        const fresh = resume < oldest;
        const start = fresh ? oldest : resume;
        try {
          const got = await fetchPage(sym, unit, base, start, end, ctl.signal);
          if (dead) return;
          fails = 0;
          const prev = cache.get(key);
          if (fresh || prev?.state !== "ok") put({ key, raw: got, from: start, to: end, state: "ok" });
          else put({ key, raw: mergeCandles(prev.raw, got), from: Math.min(prev.from, start), to: end, state: "ok" });
        } catch (e) {
          if (dead || (e as Error).name === "AbortError") return;
          fails++;
          if (cache.get(key)?.state !== "ok") put({ key, raw: [], from: 0, to: 0, state: "error", msg: (e as Error).message });
        }
      }
      // After a failure sooner: 5 s (what a busy server asks for), then 10, 20...
      if (!dead) timer = setTimeout(tick, fails ? Math.min(every, 5000 * 2 ** (fails - 1)) : every);
    };
    const onShow = () => {
      if (!document.hidden) tick();
    };
    const known = cache.get(key);
    setLoad(known ?? blank(key));
    // What's cached shows at once, refreshed shortly after.
    if (known?.state === "ok") timer = setTimeout(tick, 1500);
    else tick();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      dead = true;
      ctl.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, step]);

  // A Hyperliquid market's current candle, live: each trade moves it.
  useEffect(() => {
    if (!isHl(sym)) return;
    return followCandles(hlCoin(sym), base, (c) => {
      const prev = cache.get(key);
      if (prev?.state !== "ok") return;
      const raw = prev.raw;
      const last = raw[raw.length - 1];
      let next: Candle[];
      if (!last || c.t > last.t) next = [...raw, c];
      else if (c.t === last.t) next = [...raw.slice(0, -1), c];
      else return; // an older candle: the next page fetch has it
      put({ ...prev, raw: next, to: Math.max(prev.to, c.t + base) });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, sym, base]);

  // Older pages, while the view reaches before what's loaded.
  useEffect(() => {
    const l = cache.get(key);
    if (!l || l.state !== "ok" || busy.current) return;
    // Nothing loaded yet (a quiet coin): back to its last trade, so the
    // chart can draw its price flat since then.
    const want = l.raw.length ? wantFrom : -Infinity;
    if (want >= l.from || l.from <= lowest) return;
    const wait = 8000 - (Date.now() - failedAt.current);
    if (wait > 0) {
      const t = setTimeout(() => setKick((k) => k + 1), wait);
      return () => clearTimeout(t);
    }
    busy.current = true;
    const end = l.from;
    const start = Math.max(end - pageSecs, Math.floor(lowest / step) * step);
    fetchPage(sym, unit, base, start, end)
      .then((got) => {
        const prev = cache.get(key);
        if (prev?.state === "ok") put({ ...prev, raw: mergeCandles(got, prev.raw), from: Math.min(prev.from, start) });
      })
      .catch(() => {
        failedAt.current = Date.now();
      })
      .finally(() => {
        busy.current = false;
        setKick((k) => k + 1); // more pages, if the view still wants them
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, wantFrom, lowest, cur.from, cur.state, kick, step]);

  // Summed candles start at the first whole bucket: pages fetched at 5m may
  // begin mid-way through a 15m one, which would sum to a partial candle.
  const rows = useMemo(() => {
    if (ratio === 1) return cur.raw;
    const whole = Math.ceil(cur.from / step) * step;
    return aggregate(cur.from % step ? cur.raw.filter((c) => c.t >= whole) : cur.raw, step);
  }, [cur.raw, cur.from, ratio, step]);
  return { rows, load: cur, complete: cur.state === "ok" && cur.from <= lowest, paging: busy.current };
}
