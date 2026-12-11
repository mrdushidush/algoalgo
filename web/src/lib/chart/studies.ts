// The chart's indicators, each described once: where it goes (on the price,
// or in a pane of its own), what it draws (lines, a band, bars, dots), its
// settings and, for a pane, its scale and guide levels. The component
// computes the ones switched on; render.ts draws them; the legend, the
// menu, the settings and the PNG read their names from here. Pure.

import type { Candle } from "./candles";
import {
  adx,
  atr,
  bollinger,
  cci,
  ema,
  linreg,
  macd,
  mfi,
  obv,
  psar,
  roc,
  rsi,
  sma,
  stoch,
  stochRsi,
  supertrend,
  vwap,
  williamsR,
  type IndParams,
  type Series,
} from "./indicators";
import type { IndicatorPlot } from "@tradecanvas/commons";
import { GROUPS, TC, tcName, tcRun, type Group, type TcInfo, type TcParams, type TcRun } from "./tc";

/** A color token (render.ts and the CSS resolve it for the theme). */
export type ColKey = "ind1" | "ind2" | "accentInk" | "ink" | "ink2" | "ink3" | "up" | "down" | SerKey;
/** The series colors imported indicators take, by their color index (rotated per indicator). */
export type SerKey = "s0" | "s1" | "s2" | "s3" | "s4";
export const SERIES: SerKey[] = ["s0", "s1", "s2", "s3", "s4"];

export type Plot = {
  name: string; // in the legend, when its study has more than one
  s: Series;
  col: ColKey;
  /** line; hist: bars from zero, green above, red below (by dir if it has
   * one; in col if mono); dots: one per candle (green or red by dir if it has
   * one); trend: a line green where dir > 0, red where dir < 0, broken where
   * it turns; step: a line in steps; marks: a triangle where it has a value. */
  style?: "line" | "hist" | "dots" | "trend" | "step" | "marks";
  mono?: boolean;
  /** marks: pointing up or down, at the value or over / under the candle. */
  shape?: "up" | "down";
  pos?: "value" | "above" | "below";
  width?: number;
  dash?: number[];
  dir?: Series;
  brk?: boolean[]; // a new stroke starts here (VWAP's daily reset)
  tag?: boolean; // its last value tagged on the price axis
};
export type StudyOut = {
  plots: Plot[];
  band?: { up: Series; lo: Series };
  note?: string;
  /** An imported indicator that draws itself (render.ts gives it a viewport). */
  draw?: { t: TcInfo; run: TcRun };
  /** Its series colors start this far along (one overlay's differ from the next's). */
  shift?: number;
};

/** How a pane's values read: a price, a volume, or a plain number. */
export type ValFmt = "price" | "vol" | "num" | "f1" | "f2";

export type OwnKey =
  | "ma20" | "ema50" | "bb" | "vwap" | "lr" | "st" | "sar" | "hl" | "trades"
  | "vol" | "rsi" | "macd" | "stoch" | "srsi" | "adx" | "atr" | "cci" | "wr" | "mfi" | "obv" | "roc";
/** Ours, or one imported from TradeCanvas (tc.<its id>). */
export type IndKey = OwnKey | `tc.${string}`;

/** The settings every study reads: ours, and the imported ones' by id. */
export type StudyParams = IndParams & { tc: TcParams };

/** The indicator menu's groups: the chart's own extras first, then TradeCanvas's. */
export type MenuGroup = "chart" | Group;
export const MENU_GROUPS: readonly (readonly [MenuGroup, string])[] = [["chart", "Chart"], ...GROUPS];

export type Field = { k: keyof IndParams; label: string };

export type StudyDef = {
  k: IndKey;
  where: "price" | "pane";
  group: MenuGroup;
  name: (p: StudyParams) => string; // short, in the legend
  menu: (p: StudyParams) => string; // in the indicators menu
  title?: string; // its settings' title
  fields?: Field[];
  /** An imported indicator (its settings are its own). */
  tc?: TcInfo;
  calc?: (rows: Candle[], p: StudyParams) => StudyOut;
  keyCls?: string; // a legend key of its own (CSS)
  range?: [number, number]; // a pane's fixed scale
  levels?: number[]; // a pane's guide lines
  zone?: [number, number]; // shaded between two levels
  zero?: boolean; // a zero line
  fmt?: ValFmt;
  need?: (p: StudyParams) => number; // candles before its first value
  words?: string; // more to search the menu by
};

const closes = (rows: Candle[]) => rows.map((r) => r.c);
const LEN = "Length (candles)";

const OWN: StudyDef[] = [
  // --- on the price ---
  {
    k: "ma20", where: "price", group: "movingAverages", name: (p) => `MA ${p.ma}`, menu: (p) => `Moving average ${p.ma}`, title: "Moving average",
    fields: [{ k: "ma", label: LEN }], words: "sma simple",
    calc: (r, p) => ({ plots: [{ name: "MA", s: sma(closes(r), p.ma), col: "ind1", width: 1.5, tag: true }] }),
  },
  {
    k: "ema50", where: "price", group: "movingAverages", name: (p) => `EMA ${p.ema}`, menu: (p) => `Exponential moving average ${p.ema}`, title: "Exponential moving average",
    fields: [{ k: "ema", label: LEN }],
    calc: (r, p) => ({ plots: [{ name: "EMA", s: ema(closes(r), p.ema), col: "ind2", width: 1.5, tag: true }] }),
  },
  {
    k: "bb", where: "price", group: "bands", name: (p) => `BB ${p.bbN}, ${p.bbK}`, menu: (p) => `Bollinger bands ${p.bbN}, ${p.bbK}`, title: "Bollinger bands",
    fields: [{ k: "bbN", label: LEN }, { k: "bbK", label: "Standard deviations" }], keyCls: "k-bb",
    calc: (r, p) => {
      const b = bollinger(closes(r), p.bbN, p.bbK);
      return {
        plots: [
          { name: "basis", s: b.mid, col: "ink3", width: 1, dash: [4, 3] },
          { name: "upper", s: b.up, col: "ink3", width: 1 },
          { name: "lower", s: b.lo, col: "ink3", width: 1 },
        ],
        band: { up: b.up, lo: b.lo },
      };
    },
  },
  {
    k: "vwap", where: "price", group: "volume", name: () => "VWAP", menu: () => "VWAP (resets daily, UTC)", words: "volume weighted average",
    calc: (r) => {
      const day = (i: number) => Math.floor(r[i].t / 86400);
      return { plots: [{ name: "VWAP", s: vwap(r), col: "ink", width: 1.5, dash: [1.5, 3], brk: r.map((_, i) => i > 0 && day(i) !== day(i - 1)) }] };
    },
  },
  {
    k: "lr", where: "price", group: "bands", name: (p) => `LinReg ${p.lrN}, ${p.lrK}`, menu: (p) => `Linear regression channel ${p.lrN}, ${p.lrK}`,
    title: "Linear regression channel", fields: [{ k: "lrN", label: "Over the newest (candles)" }, { k: "lrK", label: "Standard deviations" }],
    words: "trend channel least squares lsma",
    calc: (r, p) => {
      const l = linreg(closes(r), p.lrN, p.lrK);
      return {
        plots: [
          { name: "line", s: l.mid, col: "ink2", width: 1.5 },
          { name: "upper", s: l.up, col: "ink2", width: 1, dash: [6, 4] },
          { name: "lower", s: l.lo, col: "ink2", width: 1, dash: [6, 4] },
        ],
        band: { up: l.up, lo: l.lo },
        note: l.r != null ? `fit r ${l.r.toFixed(2)}` : undefined,
      };
    },
  },
  {
    k: "st", where: "price", group: "trend", name: (p) => `Supertrend ${p.stN}, ${p.stK}`, menu: (p) => `Supertrend ${p.stN}, ${p.stK}`, title: "Supertrend",
    fields: [{ k: "stN", label: "ATR length (candles)" }, { k: "stK", label: "Factor (× ATR)" }], keyCls: "k-trend", words: "trend atr stop",
    calc: (r, p) => {
      const s = supertrend(r, p.stN, p.stK);
      return { plots: [{ name: "Supertrend", s: s.line, dir: s.dir, col: "up", style: "trend", width: 1.5, tag: true }] };
    },
  },
  {
    k: "sar", where: "price", group: "trend", name: (p) => `SAR ${p.sarA}, ${p.sarInc}, ${p.sarMax}`, menu: () => "Parabolic SAR", title: "Parabolic SAR",
    fields: [{ k: "sarA", label: "Start" }, { k: "sarInc", label: "Step" }, { k: "sarMax", label: "Maximum" }], keyCls: "k-dots", words: "stop and reverse psar",
    calc: (r, p) => ({ plots: [{ name: "SAR", s: psar(r, p.sarA, p.sarInc, p.sarMax).sar, col: "ink2", style: "dots" }] }),
  },
  { k: "hl", where: "price", group: "chart", name: () => "High and low", menu: () => "High and low in view" },
  { k: "trades", where: "price", group: "chart", name: () => "Big trades", menu: () => "Big trades (latest 100 trades)", words: "whales swaps" },

  // --- in panes below ---
  { k: "vol", where: "pane", group: "chart", name: () => "Volume", menu: () => "Volume" },
  {
    k: "rsi", where: "pane", group: "oscillators", name: (p) => `RSI ${p.rsi}`, menu: (p) => `RSI ${p.rsi}`, title: "RSI (relative strength index)",
    fields: [{ k: "rsi", label: LEN }], range: [0, 100], levels: [70, 30], zone: [30, 70], fmt: "f1", need: (p) => p.rsi + 1, words: "relative strength momentum",
    calc: (r, p) => ({ plots: [{ name: "RSI", s: rsi(closes(r), p.rsi), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "macd", where: "pane", group: "oscillators", name: (p) => `MACD ${p.macdF}, ${p.macdS}, ${p.macdSig}`, menu: (p) => `MACD ${p.macdF}, ${p.macdS}, ${p.macdSig}`, title: "MACD",
    fields: [{ k: "macdF", label: "Fast length" }, { k: "macdS", label: "Slow length" }, { k: "macdSig", label: "Signal length" }],
    zero: true, fmt: "num", need: (p) => p.macdS + p.macdSig - 1, words: "moving average convergence divergence",
    calc: (r, p) => {
      const m = macd(closes(r), p.macdF, p.macdS, p.macdSig);
      return {
        plots: [
          { name: "MACD", s: m.macd, col: "accentInk", width: 1.5 },
          { name: "signal", s: m.signal, col: "ind1", width: 1.5 },
          { name: "hist", s: m.hist, col: "ink3", style: "hist" },
        ],
      };
    },
  },
  {
    k: "stoch", where: "pane", group: "oscillators", name: (p) => `Stoch ${p.stoK}, ${p.stoS}, ${p.stoD}`, menu: (p) => `Stochastic ${p.stoK}, ${p.stoS}, ${p.stoD}`, title: "Stochastic",
    fields: [{ k: "stoK", label: "%K length" }, { k: "stoS", label: "%K smoothing" }, { k: "stoD", label: "%D smoothing" }],
    range: [0, 100], levels: [80, 20], zone: [20, 80], fmt: "f1", need: (p) => p.stoK + p.stoS - 1, words: "oscillator",
    calc: (r, p) => {
      const s = stoch(r, p.stoK, p.stoS, p.stoD);
      return { plots: [{ name: "%K", s: s.k, col: "accentInk", width: 1.5 }, { name: "%D", s: s.d, col: "ind1", width: 1.5 }] };
    },
  },
  {
    k: "srsi", where: "pane", group: "oscillators", name: (p) => `Stoch RSI ${p.srK}, ${p.srD}, ${p.srR}, ${p.srS}`, menu: () => "Stochastic RSI", title: "Stochastic RSI",
    fields: [{ k: "srR", label: "RSI length" }, { k: "srS", label: "Stochastic length" }, { k: "srK", label: "%K smoothing" }, { k: "srD", label: "%D smoothing" }],
    range: [0, 100], levels: [80, 20], zone: [20, 80], fmt: "f1", need: (p) => p.srR + p.srS + p.srK - 1, words: "oscillator",
    calc: (r, p) => {
      const s = stochRsi(closes(r), p.srR, p.srS, p.srK, p.srD);
      return { plots: [{ name: "%K", s: s.k, col: "accentInk", width: 1.5 }, { name: "%D", s: s.d, col: "ind1", width: 1.5 }] };
    },
  },
  {
    k: "adx", where: "pane", group: "trend", name: (p) => `DMI ${p.adx}`, menu: (p) => `ADX and DMI ${p.adx}`, title: "ADX and directional movement",
    fields: [{ k: "adx", label: LEN }], fmt: "f1", need: (p) => 2 * p.adx, words: "directional movement trend strength di",
    calc: (r, p) => {
      const a = adx(r, p.adx);
      return {
        plots: [
          { name: "ADX", s: a.adx, col: "accentInk", width: 1.5 },
          { name: "+DI", s: a.plus, col: "up", width: 1 },
          { name: "−DI", s: a.minus, col: "down", width: 1 },
        ],
      };
    },
  },
  {
    k: "atr", where: "pane", group: "volatility", name: (p) => `ATR ${p.atr}`, menu: (p) => `ATR ${p.atr} (average true range)`, title: "Average true range",
    fields: [{ k: "atr", label: LEN }], fmt: "price", need: (p) => p.atr, words: "volatility",
    calc: (r, p) => ({ plots: [{ name: "ATR", s: atr(r, p.atr), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "cci", where: "pane", group: "oscillators", name: (p) => `CCI ${p.cci}`, menu: (p) => `CCI ${p.cci} (commodity channel index)`, title: "Commodity channel index",
    fields: [{ k: "cci", label: LEN }], levels: [100, -100], zone: [-100, 100], zero: true, fmt: "f1", need: (p) => p.cci,
    calc: (r, p) => ({ plots: [{ name: "CCI", s: cci(r, p.cci), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "wr", where: "pane", group: "oscillators", name: (p) => `%R ${p.wr}`, menu: (p) => `Williams %R ${p.wr}`, title: "Williams %R",
    fields: [{ k: "wr", label: LEN }], range: [-100, 0], levels: [-20, -80], zone: [-80, -20], fmt: "f1", need: (p) => p.wr,
    calc: (r, p) => ({ plots: [{ name: "%R", s: williamsR(r, p.wr), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "mfi", where: "pane", group: "volume", name: (p) => `MFI ${p.mfi}`, menu: (p) => `MFI ${p.mfi} (money flow index)`, title: "Money flow index",
    fields: [{ k: "mfi", label: LEN }], range: [0, 100], levels: [80, 20], zone: [20, 80], fmt: "f1", need: (p) => p.mfi + 1, words: "volume",
    calc: (r, p) => ({ plots: [{ name: "MFI", s: mfi(r, p.mfi), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "obv", where: "pane", group: "volume", name: () => "OBV", menu: () => "On-balance volume (OBV)", fmt: "vol",
    calc: (r) => ({ plots: [{ name: "OBV", s: obv(r), col: "accentInk", width: 1.5 }] }),
  },
  {
    k: "roc", where: "pane", group: "oscillators", name: (p) => `ROC ${p.roc}`, menu: (p) => `Rate of change ${p.roc} (%)`, title: "Rate of change",
    fields: [{ k: "roc", label: LEN }], zero: true, fmt: "f2", need: (p) => p.roc + 1, words: "momentum roc",
    calc: (r, p) => ({ plots: [{ name: "ROC", s: roc(closes(r), p.roc), col: "accentInk", width: 1.5 }] }),
  },
];

/** TradeCanvas's plot as ours: its color index into our series colors, its kind as our style. */
function plotOf(pl: IndicatorPlot, run: TcRun): Plot {
  const base: Plot = {
    name: pl.title,
    s: run.cols[pl.key] ?? [],
    col: SERIES[pl.color % SERIES.length],
    width: pl.width ?? 1.5,
    dash: pl.lineStyle === "dashed" ? [6, 4] : pl.lineStyle === "dotted" ? [1.5, 3] : undefined,
    brk: run.brks[pl.key],
  };
  const dir = run.dirs[pl.key];
  switch (pl.kind ?? "line") {
    case "histogram":
      return { ...base, style: "hist", dir, mono: !pl.tone };
    case "dots":
      return { ...base, style: "dots", dir };
    case "step":
      return { ...base, style: "step" };
    case "markers": {
      const pos = pl.position === "aboveBar" ? "above" : pl.position === "belowBar" ? "below" : "value";
      const down = pl.shape ? /down/i.test(pl.shape) : pos === "above";
      return { ...base, style: "marks", shape: down ? "down" : "up", pos };
    }
    default:
      return dir ? { ...base, style: "trend", dir } : base;
  }
}

function tcStudy(t: TcInfo): StudyDef {
  const d = t.plugin.descriptor;
  const pane = d.placement === "panel";
  const sc = d.scale;
  const levels = d.levels ? [...d.levels] : undefined;
  return {
    k: `tc.${t.id}`,
    where: pane ? "pane" : "price",
    group: t.group,
    tc: t,
    name: (p) => tcName(t, p.tc),
    menu: () => d.name,
    title: d.name,
    words: `${d.shortName ?? ""} ${t.id}`,
    range: sc?.min != null && sc.max != null ? [sc.min, sc.max] : undefined,
    levels,
    zone: levels?.length === 2 ? [Math.min(...levels), Math.max(...levels)] : undefined,
    zero: sc?.zero || undefined,
    fmt: pane ? "num" : undefined,
    calc: (rows, p) => {
      const run = tcRun(t, rows, p.tc);
      const f = d.fills?.[0];
      const up = f && run.cols[f.between[0]], lo = f && run.cols[f.between[1]];
      return {
        plots: (d.plots ?? []).map((pl) => plotOf(pl, run)),
        band: up && lo ? { up, lo } : undefined,
        draw: t.custom ? { t, run } : undefined,
      };
    },
  };
}

/** Ours, then every imported one we don't already have. */
export const STUDIES: StudyDef[] = [...OWN, ...TC.map(tcStudy)];

export const STUDY = Object.fromEntries(STUDIES.map((d) => [d.k, d])) as Record<IndKey, StudyDef>;

/** An imported overlay's key in the menu: its first plot's look (nothing computed). */
export function tcLook(d: StudyDef): Plot | undefined {
  const pl = d.tc?.plugin.descriptor.plots?.[0];
  return pl ? plotOf(pl, { out: { values: new Map() }, cols: {}, dirs: {}, brks: {} }) : undefined;
}

/** Whether it has settings to open. */
export const hasSettings = (d: StudyDef) => !!(d.fields?.length || d.tc?.fields.length);

/** `out` with its series colors started `n` along (an imported overlay's, so two don't share one). */
export function shifted(out: StudyOut, n: number): StudyOut {
  if (!n) return out;
  const rot = (c: ColKey): ColKey => {
    const i = SERIES.indexOf(c as SerKey);
    return i < 0 ? c : SERIES[(i + n) % SERIES.length];
  };
  return { ...out, shift: n, plots: out.plots.map((p) => ({ ...p, col: rot(p.col) })) };
}

/** The CSS variable behind a color token (the legend's keys). */
export const COL_VAR: Record<ColKey, string> = {
  ind1: "var(--ind-1)",
  ind2: "var(--ind-2)",
  accentInk: "var(--accent-ink)",
  ink: "var(--ink)",
  ink2: "var(--ink-2)",
  ink3: "var(--ink-3)",
  up: "var(--up)",
  down: "var(--down)",
  s0: "var(--s-0)",
  s1: "var(--s-1)",
  s2: "var(--s-2)",
  s3: "var(--s-3)",
  s4: "var(--s-4)",
};

/** A pane's range over what's in view: its fixed scale, else its values
 * (and zero, for one with a zero line or bars), with a little room. */
export function paneRange(def: StudyDef, out: StudyOut | undefined, i0: number, i1: number): [number, number] {
  if (def.range) return def.range;
  let lo = Infinity, hi = -Infinity;
  if (def.zero || out?.plots.some((p) => p.style === "hist")) lo = hi = 0;
  for (const p of out?.plots ?? []) {
    for (let i = Math.max(0, i0); i <= Math.min(p.s.length - 1, i1); i++) {
      const x = p.s[i];
      if (x == null || !isFinite(x)) continue;
      if (x < lo) lo = x;
      if (x > hi) hi = x;
    }
  }
  if (!isFinite(lo)) return [0, 1];
  const pad = (hi - lo) * 0.1 || Math.abs(hi) * 0.1 || 1e-9;
  return [lo - pad, hi + pad];
}
