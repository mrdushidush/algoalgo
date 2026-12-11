// Indicators over candles, one value per candle (null while warming up).
// Pure: no React, no DOM, so `node` can run them on their own.

export type Series = (number | null)[];

type Bar = { h: number; l: number; c: number; v: number; t: number };

/** Simple moving average of the last `n` values. */
export function sma(v: number[], n: number): Series {
  const out: Series = new Array(v.length).fill(null);
  let sum = 0;
  for (let i = 0; i < v.length; i++) {
    sum += v[i];
    if (i >= n) sum -= v[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

/** Exponential moving average, seeded with the SMA of the first `n`. */
export function ema(v: number[], n: number): Series {
  const out: Series = new Array(v.length).fill(null);
  if (v.length < n) return out;
  const k = 2 / (n + 1);
  let e = 0;
  for (let i = 0; i < n; i++) e += v[i];
  e /= n;
  out[n - 1] = e;
  for (let i = n; i < v.length; i++) {
    e = v[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

/** Bollinger bands: the SMA ± k population standard deviations. */
export function bollinger(v: number[], n = 20, k = 2): { mid: Series; up: Series; lo: Series } {
  const mid = sma(v, n);
  const up: Series = new Array(v.length).fill(null);
  const lo: Series = new Array(v.length).fill(null);
  for (let i = n - 1; i < v.length; i++) {
    const m = mid[i]!;
    let s = 0;
    for (let j = i - n + 1; j <= i; j++) s += (v[j] - m) ** 2;
    const sd = Math.sqrt(s / n);
    up[i] = m + k * sd;
    lo[i] = m - k * sd;
  }
  return { mid, up, lo };
}

/** VWAP, reset at each UTC day. Our volume is a value (USD or ALGO), not a
 * quantity of the coin, so each candle's quantity is its volume over its
 * typical price: VWAP = Σ value / Σ (value / price). Before the day's first
 * trade it's null; a candle with no trade carries the day's VWAP so far. */
export function vwap(rows: Bar[], dayStart: (t: number) => number = (t) => Math.floor(t / 86400) * 86400): Series {
  const out: Series = new Array(rows.length).fill(null);
  let day = NaN, val = 0, qty = 0;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const d = dayStart(r.t);
    if (d !== day) {
      day = d;
      val = 0;
      qty = 0;
    }
    const tp = (r.h + r.l + r.c) / 3;
    if (r.v > 0 && tp > 0) {
      val += r.v;
      qty += r.v / tp;
    }
    out[i] = qty > 0 ? val / qty : null;
  }
  return out;
}

/** RSI with Wilder's smoothing. */
export function rsi(v: number[], n = 14): Series {
  const out: Series = new Array(v.length).fill(null);
  if (v.length <= n) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = v[i] - v[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  const at = (g: number, l: number) => (l === 0 ? (g === 0 ? 50 : 100) : 100 - 100 / (1 + g / l));
  out[n] = at(gain, loss);
  for (let i = n + 1; i < v.length; i++) {
    const d = v[i] - v[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = at(gain, loss);
  }
  return out;
}

/** MACD: EMA(fast) − EMA(slow), its EMA(signal), and the difference. */
export function macd(v: number[], fast = 12, slow = 26, signal = 9): { macd: Series; signal: Series; hist: Series } {
  const f = ema(v, fast), s = ema(v, slow);
  const line: Series = v.map((_, i) => (f[i] != null && s[i] != null ? f[i]! - s[i]! : null));
  const first = line.findIndex((x) => x != null);
  const sig: Series = new Array(v.length).fill(null);
  if (first >= 0) {
    const tail = ema(line.slice(first) as number[], signal);
    tail.forEach((x, j) => (sig[first + j] = x));
  }
  const hist: Series = line.map((x, i) => (x != null && sig[i] != null ? x - sig[i]! : null));
  return { macd: line, signal: sig, hist };
}

// --- series helpers: a derived series starts with nulls (its warm-up), then
// has a value at every candle ---

const first = (v: Series) => v.findIndex((x) => x != null);

/** f applied to the part of `v` after its leading nulls, put back in place. */
function onTail(v: Series, f: (x: number[]) => Series): Series {
  const out: Series = new Array(v.length).fill(null);
  const i0 = first(v);
  if (i0 < 0) return out;
  f(v.slice(i0) as number[]).forEach((x, j) => (out[i0 + j] = x));
  return out;
}

/** Wilder's moving average (TradingView's rma), seeded with the SMA of the first `n`. */
export function rma(v: number[], n: number): Series {
  const out: Series = new Array(v.length).fill(null);
  if (v.length < n) return out;
  let e = 0;
  for (let i = 0; i < n; i++) e += v[i];
  e /= n;
  out[n - 1] = e;
  for (let i = n; i < v.length; i++) {
    e = (e * (n - 1) + v[i]) / n;
    out[i] = e;
  }
  return out;
}

const smaS = (v: Series, n: number) => onTail(v, (x) => sma(x, n));
/** A 0-100 series kept in 0-100 (a running sum drifts by 1e-14). */
const pct = (v: Series) => v.map((x) => (x == null ? null : Math.min(100, Math.max(0, x))));
const rmaS = (v: Series, n: number) => onTail(v, (x) => rma(x, n));

/** The highest and the lowest of the last `n` values at each index (null before). */
function window(hi: number[], lo: number[], n: number): { hh: Series; ll: Series } {
  const hh: Series = new Array(hi.length).fill(null);
  const ll: Series = new Array(hi.length).fill(null);
  for (let i = n - 1; i < hi.length; i++) {
    let h = -Infinity, l = Infinity;
    for (let j = i - n + 1; j <= i; j++) {
      if (hi[j] > h) h = hi[j];
      if (lo[j] < l) l = lo[j];
    }
    hh[i] = h;
    ll[i] = l;
  }
  return { hh, ll };
}

/** A 0-100 stochastic of c within [ll, hh]; a flat window (a coin with no
 * trades) repeats the last value, else reads 50. */
function stochRaw(c: number[], hh: Series, ll: Series): Series {
  const out: Series = new Array(c.length).fill(null);
  let last: number | null = null;
  for (let i = 0; i < c.length; i++) {
    const h = hh[i], l = ll[i];
    if (h == null || l == null) continue;
    last = h > l ? (100 * (c[i] - l)) / (h - l) : last ?? 50;
    out[i] = last;
  }
  return out;
}

/** True range; the first candle's is its high minus its low. */
export function trueRange(rows: Bar[]): number[] {
  return rows.map((r, i) => {
    if (!i) return r.h - r.l;
    const pc = rows[i - 1].c;
    return Math.max(r.h - r.l, Math.abs(r.h - pc), Math.abs(r.l - pc));
  });
}

/** Average true range (Wilder's smoothing, as TradingView's ta.atr). */
export function atr(rows: Bar[], n = 14): Series {
  return rma(trueRange(rows), n);
}

/** Supertrend (TradingView's ta.supertrend): hl2 ± factor × ATR, each band
 * only tightening while the trend holds; dir +1 = up (the line under the
 * price), -1 = down. */
export function supertrend(rows: Bar[], n = 10, factor = 3): { line: Series; dir: Series } {
  const a = atr(rows, n);
  const line: Series = new Array(rows.length).fill(null);
  const dir: Series = new Array(rows.length).fill(null);
  let pl: number | null = null, pu: number | null = null, up: boolean | null = null;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i], v = a[i];
    if (v == null) continue;
    const mid = (r.h + r.l) / 2;
    let lb = mid - factor * v, ub = mid + factor * v;
    const pc = i ? rows[i - 1].c : r.c;
    if (pl != null && !(lb > pl || pc < pl)) lb = pl;
    if (pu != null && !(ub < pu || pc > pu)) ub = pu;
    up = up == null ? false : up ? !(r.c < lb) : r.c > ub;
    line[i] = up ? lb : ub;
    dir[i] = up ? 1 : -1;
    pl = lb;
    pu = ub;
  }
  return { line, dir };
}

/** Parabolic SAR (TradingView's ta.sar, Wilder's rules). dir +1 = the dots
 * under the price (a rise), -1 = over it. */
export function psar(rows: Bar[], start = 0.02, inc = 0.02, max = 0.2): { sar: Series; dir: Series } {
  const sar: Series = new Array(rows.length).fill(null);
  const dir: Series = new Array(rows.length).fill(null);
  if (rows.length < 2) return { sar, dir };
  let res = 0, ext = 0, af = start, below = true;
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i], p = rows[i - 1];
    let firstBar = false;
    if (i === 1) {
      below = r.c > p.c;
      ext = below ? r.h : r.l;
      res = below ? p.l : p.h;
      firstBar = true;
      af = start;
    }
    res += af * (ext - res);
    if (below) {
      if (res > r.l) {
        firstBar = true;
        below = false;
        res = Math.max(r.h, ext);
        ext = r.l;
        af = start;
      }
    } else if (res < r.h) {
      firstBar = true;
      below = true;
      res = Math.min(r.l, ext);
      ext = r.h;
      af = start;
    }
    if (!firstBar) {
      if (below && r.h > ext) {
        ext = r.h;
        af = Math.min(af + inc, max);
      } else if (!below && r.l < ext) {
        ext = r.l;
        af = Math.min(af + inc, max);
      }
    }
    if (below) {
      res = Math.min(res, p.l);
      if (i > 1) res = Math.min(res, rows[i - 2].l);
    } else {
      res = Math.max(res, p.h);
      if (i > 1) res = Math.max(res, rows[i - 2].h);
    }
    sar[i] = res;
    dir[i] = below ? 1 : -1;
  }
  return { sar, dir };
}

/** Linear regression channel over the newest `n` values (TradingView's):
 * the least-squares line, ± k standard deviations of the prices around it,
 * and how well the line fits (Pearson's |r|, 0 to 1). Null before them. */
export function linreg(v: number[], n = 100, k = 2): { mid: Series; up: Series; lo: Series; r: number | null } {
  const mid: Series = new Array(v.length).fill(null);
  const up: Series = new Array(v.length).fill(null);
  const lo: Series = new Array(v.length).fill(null);
  if (n < 2 || v.length < n) return { mid, up, lo, r: null };
  const s0 = v.length - n;
  let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0;
  for (let j = 0; j < n; j++) {
    const y = v[s0 + j];
    sx += j;
    sy += y;
    sxx += j * j;
    sxy += j * y;
    syy += y * y;
  }
  const dx = n * sxx - sx * sx, dy = n * syy - sy * sy;
  const b = (n * sxy - sx * sy) / dx;
  const a = (sy - b * sx) / n;
  let ss = 0;
  for (let j = 0; j < n; j++) ss += (v[s0 + j] - (a + b * j)) ** 2;
  const sd = Math.sqrt(ss / (n - 1));
  for (let j = 0; j < n; j++) {
    const m = a + b * j;
    mid[s0 + j] = m;
    up[s0 + j] = m + k * sd;
    lo[s0 + j] = m - k * sd;
  }
  const r = dy > 0 ? Math.min(1, Math.abs((n * sxy - sx * sy) / Math.sqrt(dx * dy))) : null;
  return { mid, up, lo, r };
}

/** Stochastic: %K = where the close sits in the last `n` candles' range,
 * smoothed over `kS`; %D its average over `dS`. */
export function stoch(rows: Bar[], n = 14, kS = 1, dS = 3): { k: Series; d: Series } {
  const { hh, ll } = window(rows.map((r) => r.h), rows.map((r) => r.l), n);
  const k = pct(smaS(stochRaw(rows.map((r) => r.c), hh, ll), kS));
  return { k, d: pct(smaS(k, dS)) };
}

/** Stochastic RSI: the stochastic of RSI(`rn`) over `sn` values, %K smoothed over kS, %D over dS. */
export function stochRsi(v: number[], rn = 14, sn = 14, kS = 3, dS = 3): { k: Series; d: Series } {
  const r = rsi(v, rn);
  const raw = onTail(r, (x) => {
    const { hh, ll } = window(x, x, sn);
    return stochRaw(x, hh, ll);
  });
  const k = pct(smaS(raw, kS));
  return { k, d: pct(smaS(k, dS)) };
}

/** Commodity channel index over the typical price (h+l+c)/3. */
export function cci(rows: Bar[], n = 20): Series {
  const tp = rows.map((r) => (r.h + r.l + r.c) / 3);
  const m = sma(tp, n);
  return tp.map((x, i) => {
    const mu = m[i];
    if (mu == null) return null;
    let md = 0;
    for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - mu);
    md /= n;
    return md > 0 ? (x - mu) / (0.015 * md) : 0;
  });
}

/** Williams %R: -100 at the low of the last `n` candles, 0 at their high. */
export function williamsR(rows: Bar[], n = 14): Series {
  const { hh, ll } = window(rows.map((r) => r.h), rows.map((r) => r.l), n);
  const s = stochRaw(rows.map((r) => r.c), hh, ll);
  return s.map((x) => (x == null ? null : x - 100));
}

/** ADX with the directional indicators +DI and −DI (TradingView's DMI, one length for both). */
export function adx(rows: Bar[], n = 14): { adx: Series; plus: Series; minus: Series } {
  const len = rows.length;
  const tr: Series = new Array(len).fill(null), pdm: Series = new Array(len).fill(null), mdm: Series = new Array(len).fill(null);
  for (let i = 1; i < len; i++) {
    const r = rows[i], p = rows[i - 1];
    const u = r.h - p.h, d = p.l - r.l;
    pdm[i] = u > d && u > 0 ? u : 0;
    mdm[i] = d > u && d > 0 ? d : 0;
    tr[i] = Math.max(r.h - r.l, Math.abs(r.h - p.c), Math.abs(r.l - p.c));
  }
  const t = rmaS(tr, n), ps = rmaS(pdm, n), ms = rmaS(mdm, n);
  const plus: Series = new Array(len).fill(null), minus: Series = new Array(len).fill(null), dx: Series = new Array(len).fill(null);
  let lp: number | null = null, lm: number | null = null;
  for (let i = 0; i < len; i++) {
    const tv = t[i];
    if (tv == null) continue;
    // A flat stretch (no trades) divides by zero: the last value stands.
    if (tv > 0) {
      lp = (100 * ps[i]!) / tv;
      lm = (100 * ms[i]!) / tv;
    }
    plus[i] = lp ?? 0;
    minus[i] = lm ?? 0;
    const sum = plus[i]! + minus[i]!;
    dx[i] = Math.abs(plus[i]! - minus[i]!) / (sum === 0 ? 1 : sum);
  }
  const a = rmaS(dx, n).map((x) => (x == null ? null : 100 * x));
  return { adx: a, plus, minus };
}

/** Money flow index: RSI's rule over money, the volume of candles whose
 * typical price rose against the volume of those where it fell. Our volume
 * is already a value (price × quantity), the money flow itself. */
export function mfi(rows: Bar[], n = 14): Series {
  const out: Series = new Array(rows.length).fill(null);
  const tp = rows.map((r) => (r.h + r.l + r.c) / 3);
  const pos = rows.map((r, i) => (i && tp[i] > tp[i - 1] ? r.v : 0));
  const neg = rows.map((r, i) => (i && tp[i] < tp[i - 1] ? r.v : 0));
  let up = 0, dn = 0;
  for (let i = 1; i < rows.length; i++) {
    up += pos[i];
    dn += neg[i];
    if (i > n) {
      up -= pos[i - n];
      dn -= neg[i - n];
    }
    if (i >= n) out[i] = dn <= 0 ? (up > 0 ? 100 : 50) : 100 - 100 / (1 + up / dn);
  }
  return out;
}

/** On-balance volume: volume added on a higher close, taken away on a
 * lower one, summed from the first candle loaded. */
export function obv(rows: Bar[]): Series {
  let s = 0;
  return rows.map((r, i) => {
    if (i) s += r.c > rows[i - 1].c ? r.v : r.c < rows[i - 1].c ? -r.v : 0;
    return s;
  });
}

/** Rate of change: the % move over `n` candles. */
export function roc(v: number[], n = 9): Series {
  return v.map((x, i) => (i >= n && v[i - n] ? (100 * (x - v[i - n])) / v[i - n] : null));
}

/** The indicators' settings (the visitor can change them; kept in prefs). */
export const DEFAULT_PARAMS = {
  ma: 20, ema: 50, bbN: 20, bbK: 2, rsi: 14, macdF: 12, macdS: 26, macdSig: 9,
  lrN: 100, lrK: 2, stN: 10, stK: 3, sarA: 0.02, sarInc: 0.02, sarMax: 0.2,
  stoK: 14, stoS: 1, stoD: 3, srR: 14, srS: 14, srK: 3, srD: 3,
  atr: 14, cci: 20, wr: 14, adx: 14, mfi: 14, roc: 9,
};
export type IndParams = typeof DEFAULT_PARAMS;
/** Each setting's lowest and highest value, and its decimals (0: a whole number). */
const LIMITS: Record<keyof IndParams, [number, number, number]> = {
  ma: [2, 500, 0], ema: [2, 500, 0], bbN: [2, 500, 0], bbK: [0.5, 5, 1],
  rsi: [2, 100, 0], macdF: [2, 100, 0], macdS: [3, 200, 0], macdSig: [2, 100, 0],
  lrN: [10, 1000, 0], lrK: [0.5, 5, 1], stN: [2, 100, 0], stK: [0.5, 10, 1],
  sarA: [0.001, 0.5, 3], sarInc: [0.001, 0.5, 3], sarMax: [0.01, 1, 2],
  stoK: [2, 200, 0], stoS: [1, 50, 0], stoD: [1, 50, 0], srR: [2, 100, 0], srS: [2, 100, 0], srK: [1, 50, 0], srD: [1, 50, 0],
  atr: [1, 200, 0], cci: [2, 200, 0], wr: [2, 200, 0], adx: [2, 100, 0], mfi: [2, 100, 0], roc: [1, 200, 0],
};

/** Saved settings made whole and sane: in range, rounded to their decimals,
 * MACD's slow above its fast, SAR's start and step no more than its maximum. */
export function cleanParams(p: Partial<Record<string, unknown>> | null | undefined): IndParams {
  const out = { ...DEFAULT_PARAMS };
  for (const k of Object.keys(LIMITS) as (keyof IndParams)[]) {
    const v = Number(p?.[k]);
    if (p?.[k] == null || !isFinite(v)) continue;
    const [lo, hi, dec] = LIMITS[k];
    const f = 10 ** dec;
    out[k] = Math.min(hi, Math.max(lo, Math.round(v * f) / f));
  }
  if (out.macdS <= out.macdF) out.macdS = Math.min(200, out.macdF + 1);
  out.sarA = Math.min(out.sarA, out.sarMax);
  out.sarInc = Math.min(out.sarInc, out.sarMax);
  return out;
}

export function paramLimits(k: keyof IndParams): [number, number, number] {
  return LIMITS[k];
}
