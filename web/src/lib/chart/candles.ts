// Candles as the chart holds them. The API serves 1m, 5m, 1h and 1d
// (TimescaleDB continuous aggregates); 15m and 4h are summed here from 5m
// and 1h. Pure, like indicators.ts.

export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number; n: number };

export const INTERVALS = [
  { k: "1m", step: 60, base: 60 },
  { k: "5m", step: 300, base: 300 },
  { k: "15m", step: 900, base: 300 },
  { k: "1h", step: 3600, base: 3600 },
  { k: "4h", step: 14400, base: 3600 },
  { k: "1D", step: 86400, base: 86400 },
] as const;
export type IntervalKey = (typeof INTERVALS)[number]["k"];

/** The API's name for a base interval. */
export function apiInterval(base: number): string {
  return base === 60 ? "1m" : base === 300 ? "5m" : base === 3600 ? "1h" : "1d";
}

/** Candles merged by time; a newer copy of a bucket replaces the older. */
export function mergeCandles(a: Candle[], b: Candle[]): Candle[] {
  if (!a.length) return b.slice();
  if (!b.length) return a.slice();
  const m = new Map<number, Candle>();
  for (const c of a) m.set(c.t, c);
  for (const c of b) m.set(c.t, c);
  return [...m.values()].sort((x, y) => x.t - y.t);
}

/** Base candles summed into `step` buckets (UTC-aligned, like the API's). */
export function aggregate(rows: Candle[], step: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const r of rows) {
    const t = Math.floor(r.t / step) * step;
    if (!cur || cur.t !== t) {
      if (cur) out.push(cur);
      cur = { t, o: r.o, h: r.h, l: r.l, c: r.c, v: r.v, n: r.n };
    } else {
      cur.h = Math.max(cur.h, r.h);
      cur.l = Math.min(cur.l, r.l);
      cur.c = r.c;
      cur.v += r.v;
      cur.n += r.n;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Every bucket from the first candle to the last, gaps flat at the close before.
 * Nothing before the first candle: we may hold no data there (history begins
 * 2026-06-09 14:12 UTC), and a flat line would draw prices nobody saw. */
export function fillGaps(rows: Candle[], step: number): Candle[] {
  if (!rows.length) return [];
  const out: Candle[] = [];
  let prev = rows[0].o;
  let i = 0;
  const last = rows[rows.length - 1].t;
  for (let t = rows[0].t; t <= last; t += step) {
    if (i < rows.length && rows[i].t === t) {
      out.push(rows[i]);
      prev = rows[i].c;
      i++;
    } else if (i < rows.length && rows[i].t < t) {
      // Off the grid (shouldn't happen): take it as is.
      out.push(rows[i]);
      prev = rows[i].c;
      i++;
      t -= step;
    } else {
      out.push({ t, o: prev, h: prev, l: prev, c: prev, v: 0, n: 0 });
    }
  }
  return out;
}

/** The candles with the live price folded into the current bucket. */
export function withLive(rows: Candle[], live: number | null | undefined, step: number, now: number): Candle[] {
  if (!rows.length || live == null || !isFinite(live) || live <= 0) return rows;
  const out = rows.slice();
  const bucket = Math.floor(now / step) * step;
  let last = out[out.length - 1];
  if (last.t > bucket) return out;
  if (last.t === bucket) {
    out[out.length - 1] = { ...last, c: live, h: Math.max(last.h, live), l: Math.min(last.l, live) };
    return out;
  }
  // Flat buckets up to now, then the current one from the last close. A coin
  // quiet for a week at 1m needs 10k: past that, the live bucket waits.
  if ((bucket - last.t) / step > 10000) return out;
  for (let t = last.t + step; t < bucket; t += step) {
    out.push({ t, o: last.c, h: last.c, l: last.c, c: last.c, v: 0, n: 0 });
  }
  last = out[out.length - 1];
  out.push({ t: bucket, o: last.c, h: Math.max(last.c, live), l: Math.min(last.c, live), c: live, v: 0, n: 0 });
  return out;
}

/** How the price is drawn. Heikin Ashi candles are smoothed: each opens
 * midway through the one before and closes at the mean of its OHLC. */
export type ChartKind = "candles" | "hollow" | "bars" | "ha" | "line" | "area";
export const CHART_KINDS: ChartKind[] = ["candles", "hollow", "bars", "ha", "line", "area"];

export function heikinAshi(rows: Candle[]): Candle[] {
  const out: Candle[] = [];
  let po = 0, pc = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const c = (r.o + r.h + r.l + r.c) / 4;
    const o = i === 0 ? (r.o + r.c) / 2 : (po + pc) / 2;
    out.push({ t: r.t, o, h: Math.max(r.h, o, c), l: Math.min(r.l, o, c), c, v: r.v, n: r.n });
    po = o;
    pc = c;
  }
  return out;
}
