// TradeCanvas's built-in indicators (MIT, vendored unchanged under
// src/vendor/tradecanvas) as studies of our own chart: their math, our
// panes, legend, menu, settings and renderer. The ones we already had keep
// ours. Ten draw what plots can't (a cloud, boxes, profiles): those keep
// their own drawing code, given a viewport made from our geometry.

import type {
  DataSeries,
  IndicatorConfig,
  IndicatorInputSpec,
  IndicatorOutput,
  IndicatorPlot,
  IndicatorPlugin,
  IndicatorValue,
  Theme,
  ViewportState,
} from "@tradecanvas/commons";
import { DARK_THEME, isPriceSource, LIGHT_THEME, PRICE_SOURCES, sourcePrice } from "@tradecanvas/commons";
import { BUILT_IN_FACTORIES } from "@/vendor/tradecanvas/core/indicators/builtInFactories";
import { indicatorCategory } from "@/vendor/tradecanvas/core/indicators/categories";
import type { Candle } from "./candles";
import type { Series } from "./indicators";

/** A TradeCanvas indicator's settings, as the visitor set them (absent: its defaults). */
export type TcValue = number | string | boolean;
export type TcParams = Record<string, Record<string, TcValue>>;

/** The picker's groups, in TradeCanvas's order (ours are given one too, in studies.ts). */
export const GROUPS = [
  ["movingAverages", "Moving averages"],
  ["trend", "Trend"],
  ["oscillators", "Oscillators"],
  ["volatility", "Volatility"],
  ["volume", "Volume"],
  ["bands", "Bands and channels"],
  ["patterns", "Patterns and levels"],
  ["other", "Other"],
] as const;
export type Group = (typeof GROUPS)[number][0];

/** TradeCanvas ids we already draw with our own code (studies.ts), so not twice. */
const OURS = new Set([
  "sma", "ema", "bb", "vwap", "lrc", "supertrend", "psar",
  "rsi", "macd", "stochastic", "stochrsi", "adx", "atr", "cci", "williamsR", "mfi", "obv", "roc",
]);

/** One setting of a TradeCanvas indicator, for the settings dialog. */
export type TcField = {
  k: string;
  label: string;
  /** num: a number box; pick: a list (a price source, or the indicator's options); flag: a checkbox. */
  kind: "num" | "pick" | "flag";
  int?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: { v: string | number; label: string }[];
  def: TcValue;
};

export type TcInfo = {
  id: string;
  plugin: IndicatorPlugin;
  fields: TcField[];
  group: Group;
  /** Drawn by its own code (the plots still give the legend and the scale). */
  custom: boolean;
  /** Its settings before the visitor's: TradeCanvas's, with ours over them (OUR_DEFAULTS). */
  defaults: Record<string, TcValue>;
};

const SOURCE_LABEL: Record<string, string> = {
  close: "Close", open: "Open", high: "High", low: "Low",
  hl2: "(H+L)/2", hlc3: "(H+L+C)/3", ohlc4: "(O+H+L+C)/4", hlcc4: "(H+L+C+C)/4",
};

/** The higher timeframes offered for an indicator that reads one. */
const TIMEFRAMES = ["15m", "30m", "1h", "2h", "4h", "6h", "12h", "1d", "1w"];

/** Defaults of ours over TradeCanvas's (its files stay unchanged). The multi-timeframe MA's
 * 50 daily closes need 50 days of candles and our history starts 2026-12-03, so it showed
 * nothing: 20 four-hour closes (3.3 days) instead. Back to TradeCanvas's 1d × 50 once the
 * history is deep enough. */
const OUR_DEFAULTS: Record<string, Record<string, TcValue>> = {
  mtfma: { timeframe: "4h", period: 20 },
};

/** "fastPeriod" → "Fast period". */
function words(k: string): string {
  const s = k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function fieldOf(k: string, spec: IndicatorInputSpec, def: unknown): TcField | null {
  const label = spec.label ?? words(k);
  if (spec.source) {
    return { k, label: spec.label ?? "Source", kind: "pick", options: PRICE_SOURCES.map((v) => ({ v, label: SOURCE_LABEL[v] ?? v })), def: "close" };
  }
  if (spec.options) {
    const options = spec.options.map((o) => (typeof o === "object" ? { v: o.value, label: o.label } : { v: o, label: words(String(o)) }));
    return { k, label, kind: "pick", options, def: (def as TcValue) ?? options[0]?.v ?? "" };
  }
  if (spec.kind === "boolean") return { k, label, kind: "flag", def: !!def };
  if (spec.kind === "int" || spec.kind === "number" || typeof def === "number") {
    const int = spec.kind === "int";
    return { k, label, kind: "num", int, min: spec.min, max: spec.max, step: spec.step ?? (int ? 1 : undefined), def: typeof def === "number" ? def : 0 };
  }
  return null; // colors, text: not offered
}

/** Every TradeCanvas indicator we don't already have, in its catalog's order. */
export const TC: TcInfo[] = BUILT_IN_FACTORIES.map((f) => f())
  .filter((p) => !OURS.has(p.descriptor.id))
  .map((plugin) => {
    const d = plugin.descriptor;
    const defaults = { ...(d.defaultConfig as Record<string, TcValue>), ...OUR_DEFAULTS[d.id] };
    const fields: TcField[] = [];
    for (const [k, spec] of Object.entries(d.inputs ?? {})) {
      const f = fieldOf(k, spec, defaults[k]);
      if (f) fields.push(f);
    }
    // A setting in its defaults the inputs don't describe: a number box all the
    // same, and a higher timeframe (the multi-timeframe MA's) a list.
    for (const [k, v] of Object.entries(defaults)) {
      if (fields.some((f) => f.k === k)) continue;
      if (typeof v === "number") fields.push({ k, label: words(k), kind: "num", def: v });
      else if (k === "timeframe" && typeof v === "string") {
        fields.push({ k, label: "Timeframe", kind: "pick", options: TIMEFRAMES.map((t) => ({ v: t, label: t })), def: v });
      }
    }
    const group = indicatorCategory(d) as string;
    // Their own render() is the base class's unless it draws more than plots.
    const custom = Object.prototype.hasOwnProperty.call(Object.getPrototypeOf(plugin), "render");
    return { id: d.id, plugin, fields, group: (GROUPS.some(([g]) => g === group) ? group : "other") as Group, custom, defaults };
  });

export const TC_BY_ID = new Map(TC.map((t) => [t.id, t]));

/** Its settings: the visitor's, within each one's limits, else its defaults. */
export function tcParams(t: TcInfo, all: TcParams | undefined): Record<string, TcValue> {
  const saved = all?.[t.id] ?? {};
  const out: Record<string, TcValue> = { ...t.defaults };
  for (const f of t.fields) {
    const v = saved[f.k];
    if (v == null) continue;
    if (f.kind === "num") {
      const n = Number(v);
      if (!isFinite(n)) continue;
      let x = f.int ? Math.round(n) : n;
      if (f.min != null) x = Math.max(f.min, x);
      if (f.max != null) x = Math.min(f.max, x);
      out[f.k] = x;
    } else if (f.kind === "flag") out[f.k] = !!v;
    else if (f.options?.some((o) => o.v === v)) out[f.k] = v;
  }
  return out;
}

/** Saved settings kept only where they name an indicator and hold plain values. */
export function cleanTc(p: unknown): TcParams {
  const out: TcParams = {};
  if (!p || typeof p !== "object") return out;
  for (const [id, v] of Object.entries(p as Record<string, unknown>)) {
    if (!TC_BY_ID.has(id) || !v || typeof v !== "object") continue;
    const one: Record<string, TcValue> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === "number" || typeof x === "string" || typeof x === "boolean") one[k] = x;
    }
    out[id] = one;
  }
  return out;
}

/** Its short name with its numbers, as TradingView's legend has it ("Aroon 25"). */
export function tcName(t: TcInfo, all: TcParams | undefined): string {
  const d = t.plugin.descriptor;
  const p = tcParams(t, all);
  // Its numbers, its other choices, and its source unless it's the close.
  const shown = t.fields.flatMap((f) => {
    if (f.kind === "num") return [p[f.k]];
    if (f.kind !== "pick" || (f.k === "source" && p[f.k] === "close")) return [];
    return [f.options?.find((o) => o.v === p[f.k])?.label ?? p[f.k]];
  });
  return [d.shortName ?? d.name, shown.join(", ")].filter(Boolean).join(" ");
}

/** Our candles as TradeCanvas bars (its times are in milliseconds). */
function barsOf(rows: Candle[], source: unknown): DataSeries {
  const bars = rows.map((r) => ({ time: r.t * 1000, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v }));
  if (isPriceSource(source) && source !== "close") for (const b of bars) b.close = sourcePrice(b, source);
  return bars;
}

/** One value of every bar for `key` (null where it has none). */
function column(out: IndicatorOutput, rows: Candle[], key: string): Series {
  const s = out.series;
  if (s && s.length === rows.length) return s.map((v) => num(v?.[key]));
  return rows.map((r) => num(out.values.get(r.t * 1000)?.[key]));
}

function num(x: number | undefined): number | null {
  return x == null || !isFinite(x) ? null : x;
}

/** Whether a two-tone plot is in its up color at `v` (TradeCanvas's plots.ts rule). */
function upTone(p: IndicatorPlot, v: IndicatorValue | null | undefined): boolean | null {
  if (!v || !p.tone) return null;
  if (p.tone === "sign") return (v[p.key] ?? 0) >= 0;
  return v[p.tone.field] === 1;
}

export type TcRun = {
  out: IndicatorOutput;
  /** Its plots' one value a bar, by key, and each two-tone plot's direction (+1 up, -1 down). */
  cols: Record<string, Series>;
  dirs: Record<string, Series>;
  /** A plot with a breakOn field: a new stroke where that field changes. */
  brks: Record<string, boolean[]>;
};

/** Run it over our candles. */
export function tcRun(t: TcInfo, rows: Candle[], all: TcParams | undefined): TcRun {
  const params = tcParams(t, all);
  const config: IndicatorConfig = { id: t.id, instanceId: t.id, params, exchangeTimeZone: "UTC" };
  const src = t.fields.find((f) => f.kind === "pick" && f.k === "source");
  let out: IndicatorOutput;
  try {
    out = t.plugin.calculate(barsOf(rows, src ? params[src.k] : undefined), config);
  } catch (e) {
    console.warn(`indicator ${t.id} failed:`, e);
    out = { values: new Map() };
  }
  const cols: Record<string, Series> = {}, dirs: Record<string, Series> = {}, brks: Record<string, boolean[]> = {};
  for (const p of t.plugin.descriptor.plots ?? []) {
    cols[p.key] = column(out, rows, p.key);
    if (p.tone) {
      const s = out.series;
      dirs[p.key] = rows.map((r, i) => {
        const v = s && s.length === rows.length ? s[i] : out.values.get(r.t * 1000);
        const u = upTone(p, v);
        return u == null ? null : u ? 1 : -1;
      });
    }
    if (p.breakOn) {
      const f = column(out, rows, p.breakOn);
      brks[p.key] = f.map((v, i) => i > 0 && v !== f[i - 1]);
    }
  }
  return { out, cols, dirs, brks };
}

/** The theme TradeCanvas's own drawing code reads, in our colors. */
export function tcTheme(dark: boolean, c: { ink: string; ink2: string; surface: string; grid: string; up: string; down: string }): Theme {
  const base = dark ? DARK_THEME : LIGHT_THEME;
  return { ...base, background: c.surface, text: c.ink, textSecondary: c.ink2, grid: c.grid, candleUp: c.up, candleDown: c.down };
}

/** A TradeCanvas viewport over one of our panes: bar i's center at `x0 + i × unit`, `lo..hi` over `top..top+h` (log: prices). */
export function tcViewport(o: { i0: number; i1: number; x0: number; unit: number; bw: number; plotW: number; top: number; h: number; lo: number; hi: number; log: boolean }): ViewportState {
  return {
    visibleRange: { from: o.i0, to: o.i1 },
    priceRange: { min: o.lo, max: o.hi },
    barWidth: o.bw,
    barSpacing: Math.max(0, o.unit - o.bw),
    offset: o.bw / 2 - o.x0,
    chartRect: { x: 0, y: o.top, width: o.plotW, height: o.h },
    logScale: o.log,
  };
}
