// Draws the coin chart on a canvas: the price pane (candles, hollow candles,
// bars, Heikin Ashi, a line or an area; the overlays, big-trade marks, the
// visitor's drawings and alerts), then volume and the other indicators
// each in a pane of its own with its own axis (never a second axis on the
// price pane), the time axis, and the crosshair on top. No React here: the
// component computes the geometry (each pane's scale included) and hands
// everything over.

import type { Candle, ChartKind } from "@/lib/chart/candles";
import { distToSegment, FIB_LEVELS, fibPrice, isTwoPoint, type Drawing, type OnePoint, type Pt } from "@/lib/chart/drawings";
import type { Series } from "@/lib/chart/indicators";
import { SERIES, STUDY, type ColKey, type IndKey, type Plot, type StudyOut, type StudyParams, type ValFmt } from "@/lib/chart/studies";
import { tcTheme, tcViewport } from "@/lib/chart/tc";
import { renderTc, tcFrame, tcSegments, warnOnce, type TcFrame } from "@/lib/chart/tcdraw";
import { logTicks, niceTicks, timeTicks } from "@/lib/chart/scale";
import { withUnit, type Unit } from "@/lib/chart/fmt";
import { faces } from "@/lib/faces";
import { fmtAmount, fmtUsd } from "@/lib/format";

export type PaneKind = "price" | IndKey;
/** A pane and its scale: lo and hi are the price's in scale space (log10
 * when log), a lower pane's its values (auto, or as the visitor set them). */
export type Pane = { kind: PaneKind; top: number; h: number; lo: number; hi: number; manual: boolean };
export type { Unit };

export type Geo = {
  w: number;
  h: number;
  plotW: number;
  panes: Pane[];
  price: Pane;
  axisY: number; // top of the time axis
  R: number; // time at the right edge
  edge: number; // the end of the newest candle
  live: boolean; // following the newest candle (new ones scroll the view)
  span: number; // seconds across the plot
  step: number;
  t0: number; // rows[0].t
  spacing: number; // pixels per candle
  bw: number; // candle body width
  i0: number; // first and last candle in view (clamped to rows)
  i1: number;
  log: boolean;
  lo: number; // price range, in scale space (log10 when log)
  hi: number;
  xOfT: (t: number) => number; // a candle's center, from its bucket time
  tOfX: (x: number) => number; // the time under x (continuous)
  yOf: (p: number) => number;
  pOf: (y: number) => number;
};

/** The indicators switched on, computed. */
export type Studies = Partial<Record<IndKey, StudyOut>>;

export type Marks = Map<number, { b: number; bu: number; s: number; su: number }>;

export type Hover = { i: number; x: number; y: number } | null;

export type Scene = {
  rows: Candle[]; // the real candles
  bars: Candle[]; // as drawn: the same, or Heikin Ashi
  kind: ChartKind;
  unit: Unit;
  studies: Studies;
  overlays: IndKey[]; // the ones drawn on the price (not hidden), in order
  params: StudyParams;
  marks: Marks | null;
  hover: Hover;
  plus: boolean; // the crosshair's "+" by the price axis (add an alert or a line there)
  drawings: Drawing[];
  selected: string | null;
  draft: Drawing | null; // one being drawn
  measure: { a: Pt; b: Pt } | null;
  alerts: { id: string; price: number }[]; // this coin's armed alerts, in this currency
  selAlert: string | null;
  countdown: string | null; // time left in the newest candle, under its price
  hl: boolean; // the high and the low in view, labeled
  firstT: number | null; // where our data starts, if it's in the loaded range
  fmt: (v: number) => string; // a price, in full
  fmtTick: (v: number, spacing: number) => string; // a price on the axis, given the ticks' spacing
};

export const PAD_R = 72;
export const PAD_T = 8;
export const PAD_B = 22;
export const GAP = 8;
/** The crosshair's "+" sits this far left of the price axis (16 px wide). */
export const PLUS_OFF = 20;

type Colors = Record<ColKey | "grid" | "axis" | "accent" | "surface" | "surface2" | "surface3", string>;

export function readColors(): Colors {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return {
    up: v("--up"),
    down: v("--down"),
    grid: v("--grid"),
    axis: v("--axis"),
    ink: v("--ink"),
    ink2: v("--ink-2"),
    ink3: v("--ink-3"),
    accent: v("--accent"),
    accentInk: v("--accent-ink"),
    surface: v("--surface"),
    surface2: v("--surface-2"),
    surface3: v("--surface-3"),
    ind1: v("--ind-1") || "#c8a000",
    ind2: v("--ind-2") || "#9887ef",
    s0: v("--s-0") || "#6ea4ff",
    s1: v("--s-1") || "#c8a000",
    s2: v("--s-2") || "#9887ef",
    s3: v("--s-3") || "#22b8c8",
    s4: v("--s-4") || "#ef6fa8",
  };
}

// Axis, legend and label text, in the page's mono (lib/faces.ts).
const FONT = () => `11px ${faces().mono}`;
const FONT_B = () => `600 11px ${faces().mono}`;
const FONT_S = () => `500 10px ${faces().mono}`;

export function fmtSmall(v: number): string {
  if (!isFinite(v)) return "—";
  if (v === 0) return "0";
  const a = Math.abs(v);
  if (a >= 1000) return fmtAmount(v);
  if (a >= 1) return v.toFixed(2);
  if (a >= 0.001) return v.toPrecision(3);
  return v.toExponential(1);
}

export function fmtVol(unit: Unit, v: number): string {
  return unit === "usd" ? fmtUsd(v) : withUnit(unit, fmtAmount(v));
}

/** A lower pane's value ↔ y (4 px kept clear at its top and bottom). */
export function subScale(p: Pane) {
  const top = p.top + 4, h = p.h - 8;
  const span = p.hi - p.lo || 1;
  return {
    y: (v: number) => top + (1 - (v - p.lo) / span) * h,
    v: (y: number) => p.lo + (1 - (y - top) / h) * span,
  };
}

/** A lower pane's value, as its indicator reads. */
export function fmtVal(fmt: ValFmt | undefined, v: number, s: Pick<Scene, "unit" | "fmt">): string {
  if (!isFinite(v)) return "—";
  switch (fmt) {
    case "price":
      return s.fmt(v);
    case "vol":
      return `${v < 0 ? "−" : ""}${fmtVol(s.unit, Math.abs(v))}`;
    case "f1":
      return v.toFixed(1);
    case "f2":
      return v.toFixed(2);
    default:
      return fmtSmall(v);
  }
}

export function drawChart(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const { rows } = s;
  ctx.clearRect(0, 0, g.w, g.h);
  ctx.font = FONT();
  ctx.lineWidth = 1;
  ctx.setLineDash([]);
  if (!rows.length) return;

  // Time grid and labels: round times, ≥ 90 px apart.
  const tStart = g.R - g.span, tEnd = g.R;
  const ticks = timeTicks(tStart, tEnd, (90 * g.span) / g.plotW);
  ctx.strokeStyle = c.grid;
  for (const tk of ticks) {
    const x = Math.round(g.xOfT(tk.t - g.step / 2)) + 0.5;
    if (x < 0 || x > g.plotW) continue;
    for (const p of g.panes) {
      ctx.beginPath();
      ctx.moveTo(x, p.top);
      ctx.lineTo(x, p.top + p.h);
      ctx.stroke();
    }
  }
  ctx.fillStyle = c.ink3;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  for (const tk of ticks) {
    const x = g.xOfT(tk.t - g.step / 2);
    if (x < 20 || x > g.plotW - 20) continue;
    ctx.fillText(timeTick(tk.t, tk.step), x, g.h - 6);
  }
  // The time axis line.
  ctx.strokeStyle = c.axis;
  ctx.beginPath();
  ctx.moveTo(0, g.axisY + 0.5);
  ctx.lineTo(g.plotW, g.axisY + 0.5);
  ctx.stroke();

  for (const p of g.panes) {
    ctx.save();
    if (p.kind === "price") drawPrice(ctx, g, s, c);
    else drawSub(ctx, g, s, c, p);
    ctx.restore();
    // A hairline between panes.
    if (p !== g.panes[0]) {
      ctx.strokeStyle = c.axis;
      ctx.beginPath();
      ctx.moveTo(0, p.top - GAP / 2 + 0.5);
      ctx.lineTo(g.w, p.top - GAP / 2 + 0.5);
      ctx.stroke();
    }
  }
  drawVlines(ctx, g, s, c);
  drawCrosshair(ctx, g, s, c);
}

function clip(ctx: CanvasRenderingContext2D, g: Geo, p: Pane) {
  ctx.beginPath();
  ctx.rect(0, p.top, g.plotW, p.h);
  ctx.clip();
}

function drawPrice(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const { rows } = s;
  const overlays = s.overlays.map((k) => s.studies[k]).filter((o): o is StudyOut => !!o);
  const p = g.price;
  // Price grid and axis.
  const lo = g.log ? 10 ** g.lo : g.lo, hi = g.log ? 10 ** g.hi : g.hi;
  const want = Math.max(2, Math.round(p.h / 70));
  const ticks = g.log ? logTicks(lo, hi, want) : niceTicks(lo, hi, want);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  for (let k = 0; k < ticks.length; k++) {
    const v = ticks[k];
    const y = Math.round(g.yOf(v)) + 0.5;
    if (y < p.top + 6 || y > p.top + p.h - 6) continue;
    const d = ticks.length > 1 ? Math.abs((ticks[k + 1] ?? ticks[k - 1]) - v) : 0;
    ctx.strokeStyle = c.grid;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.stroke();
    ctx.fillStyle = c.ink2;
    ctx.fillText(s.fmtTick(v, d), g.plotW + 8, y);
  }

  ctx.save();
  clip(ctx, g, p);

  // Where our data starts, when it's in view: nothing is drawn before it.
  if (s.firstT != null) {
    const x = g.xOfT(s.firstT) - g.spacing / 2;
    if (x > 40 && x < g.plotW) {
      ctx.fillStyle = c.surface2;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(0, p.top, x, p.h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = c.axis;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, p.top);
      ctx.lineTo(Math.round(x) + 0.5, p.top + p.h);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = c.ink3;
      ctx.textAlign = "right";
      ctx.textBaseline = "bottom";
      ctx.fillText("our data starts here", x - 6, p.top + p.h - 6);
    }
  }

  // Channels (Bollinger, linear regression): a faint band behind the candles.
  for (const o of overlays) if (o.band) band(ctx, g, rows, o.band.up, o.band.lo, c.ink, 0.05);

  // The price itself.
  drawBars(ctx, g, s, c);

  // The high and the low of what's in view.
  if (s.hl) drawHighLow(ctx, g, s, c);

  // The overlays, over the price (an imported one that draws itself, by its own code).
  for (const o of overlays) {
    if (o.draw) drawTc(ctx, g, s, c, o, { top: p.top, h: p.h, lo: g.log ? 10 ** g.lo : g.lo, hi: g.log ? 10 ** g.hi : g.hi, log: g.log });
    else for (const pl of o.plots) plot(ctx, g, rows, pl, c);
  }

  // Big trades: ▲ under the candle for buys, ▼ over it for sells.
  if (s.marks) {
    for (let i = g.i0; i <= g.i1; i++) {
      const m = s.marks.get(rows[i].t);
      if (!m) continue;
      const x = g.xOfT(rows[i].t);
      const k = s.bars[i] ?? rows[i];
      if (m.b) tri(ctx, x, g.yOf(k.l) + 5, markSize(m.bu), true, c.up, c.surface);
      if (m.s) tri(ctx, x, g.yOf(k.h) - 5, markSize(m.su), false, c.down, c.surface);
    }
  }

  // The visitor's alerts, drawings, and one being drawn.
  for (const a of s.alerts) {
    const y = Math.round(g.yOf(a.price)) + 0.5;
    const sel = a.id === s.selAlert;
    ctx.strokeStyle = sel ? c.ink : c.ink2;
    ctx.lineWidth = sel ? 2 : 1;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
  }
  // Ours, and TradeCanvas's tools (tcdraw.ts) on a frame of this pane, in the order drawn.
  const tf = rows.length && (s.draft?.kind === "tc" || s.drawings.some((d) => d.kind === "tc")) ? drawFrame(g, rows, s.fmt) : null;
  const theme = tf ? tcTheme(document.documentElement.dataset.theme !== "light", c) : null;
  const one = (d: Drawing, sel: boolean) => {
    if (d.kind === "vline") return;
    if (d.kind !== "tc") drawDrawing(ctx, g, s, d, sel, c);
    else if (tf && theme) renderTc(ctx, tf, d, drawColor(d, c), sel, theme);
  };
  for (const d of s.drawings) one(d, d.id === s.selected);
  if (s.draft) one(s.draft, true);
  if (s.measure) drawMeasure(ctx, g, s.measure, c);
  ctx.restore();

  // The last price: a dashed line and its tag on the axis. Then the
  // overlays' tags (their names are in the legend) and the drawings'.
  const last = rows[rows.length - 1];
  const ly = g.yOf(last.c);
  if (ly >= p.top && ly <= p.top + p.h) {
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = c.accent;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(ly) + 0.5);
    ctx.lineTo(g.plotW, Math.round(ly) + 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  type Tag = { y: number; text: string; sub?: string; bg: string; fg: string; h: number };
  const tags: Tag[] = [];
  for (const d of s.drawings) {
    if (d.kind !== "hline") continue;
    const col = drawColor(d, c);
    tags.push({ y: g.yOf(d.a.p), text: s.fmt(d.a.p), bg: col, fg: inkOn(col), h: 18 });
  }
  for (const a of s.alerts) tags.push({ y: g.yOf(a.price), text: `🔔 ${s.fmt(a.price)}`, bg: c.surface3, fg: c.ink, h: 18 });
  for (const o of overlays) {
    for (const p of o.plots) {
      if (!p.tag) continue;
      const i = Math.min(g.i1, p.s.length - 1);
      const v = p.s[i];
      if (v == null) continue;
      const col = p.style === "trend" ? ((p.dir?.[i] ?? 1) > 0 ? c.up : c.down) : c[p.col];
      tags.push({ y: g.yOf(v), text: s.fmt(v), bg: col, fg: inkOn(col), h: 18 });
    }
  }
  const lastTag: Tag = {
    y: Math.max(p.top + 9, Math.min(p.top + p.h - 9 - (s.countdown ? 12 : 0), ly)),
    text: s.fmt(last.c),
    sub: s.countdown ?? undefined,
    bg: c.accent,
    fg: inkOn(c.accent),
    h: s.countdown ? 30 : 18,
  };
  tags.push(lastTag);
  // Tags that would overlap are nudged apart, in price order; the last
  // price's is drawn last, so it's never hidden (its dashed line keeps the
  // exact level).
  const shown = tags.filter((t) => t.y >= p.top && t.y <= p.top + p.h);
  const order = shown.slice().sort((a, b) => a.y - b.y);
  for (let k = 1; k < order.length; k++) order[k].y = Math.max(order[k].y, order[k - 1].y + order[k - 1].h);
  const end = order[order.length - 1];
  const over = end ? end.y - 9 + end.h - (p.top + p.h) : 0;
  if (over > 0) for (const t of order) t.y -= over;
  for (const t of shown) tag(ctx, t.text, g.plotW + 2, t.y, t.bg, t.fg, t.sub);
}

/** A faint fill between two lines (a channel). */
function band(ctx: CanvasRenderingContext2D, g: Geo, rows: Candle[], up: Series, lo: Series, color: string, alpha: number, y?: (v: number) => number) {
  const yOf = y ?? g.yOf;
  const a = Math.max(0, g.i0 - 1), b = Math.min(rows.length - 1, g.i1 + 1);
  ctx.beginPath();
  let started = false;
  for (let i = a; i <= b; i++) {
    if (up[i] == null) continue;
    const x = g.xOfT(rows[i].t), yy = yOf(up[i]!);
    if (!started) {
      ctx.moveTo(x, yy);
      started = true;
    } else ctx.lineTo(x, yy);
  }
  for (let i = b; i >= a; i--) {
    if (lo[i] == null) continue;
    ctx.lineTo(g.xOfT(rows[i].t), yOf(lo[i]!));
  }
  if (!started) return;
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.fill();
  ctx.globalAlpha = 1;
}

/** An imported indicator that draws more than plots (a cloud, boxes, a
 * profile): its own render(), on a TradeCanvas viewport over the pane. */
function drawTc(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors, o: StudyOut, pane: { top: number; h: number; lo: number; hi: number; log: boolean }) {
  const { rows } = s;
  if (!o.draw || !rows.length) return;
  const x0 = g.xOfT(rows[0].t);
  const unit = rows.length > 1 ? g.xOfT(rows[1].t) - x0 : g.spacing;
  const vp = tcViewport({ i0: g.i0, i1: g.i1, x0, unit, bw: g.bw, plotW: g.plotW, ...pane });
  const n = o.shift ?? 0;
  const colors = SERIES.map((_, i) => c[SERIES[(i + n) % SERIES.length]]);
  const dark = document.documentElement.dataset.theme !== "light";
  ctx.save();
  try {
    o.draw.t.plugin.render(ctx, o.draw.run.out, vp, { colors, lineWidths: colors.map(() => 1.5), opacity: 1 }, { theme: tcTheme(dark, c) });
  } catch (e) {
    warnOnce(`indicator ${o.draw.t.id}`, "draw", e);
  }
  ctx.restore();
}

/** What TradeCanvas's drawing tools see: the price pane, our candles as their bars, our price and time formats. */
export function drawFrame(g: Geo, rows: Candle[], fmt: (v: number) => string): TcFrame {
  const x0 = rows.length ? g.xOfT(rows[0].t) : 0;
  const unit = rows.length > 1 ? g.xOfT(rows[1].t) - x0 : g.spacing;
  const vp = tcViewport({ i0: g.i0, i1: g.i1, x0, unit, bw: g.bw, plotW: g.plotW, top: g.price.top, h: g.price.h, lo: g.log ? 10 ** g.lo : g.lo, hi: g.log ? 10 ** g.hi : g.hi, log: g.log });
  const tstep = g.step < 86400 ? 60 : g.step;
  return tcFrame({ ...vp, formatPrice: fmt, formatTime: (ms) => fullTime(ms / 1000, tstep) }, rows, g.step);
}

/** One of an indicator's plots: a line (or steps), dots, triangles, or a line colored by its trend. */
function plot(ctx: CanvasRenderingContext2D, g: Geo, rows: Candle[], p: Plot, c: Colors, y?: (v: number) => number) {
  const yOf = y ?? g.yOf;
  const a = Math.max(0, g.i0 - 1), b = Math.min(rows.length - 1, g.i1 + 1, p.s.length - 1);
  if (p.style === "hist") return; // drawn with its pane's bars
  if (p.style === "marks") {
    const r = Math.max(2.5, Math.min(5, g.bw / 2));
    for (let i = a; i <= b; i++) {
      const v = p.s[i];
      if (v == null) continue;
      const up = p.shape !== "down";
      // Over the candle points down at it, under it points up.
      const at = p.pos === "above" && !y ? yOf(rows[i].h) - 4 : p.pos === "below" && !y ? yOf(rows[i].l) + 4 : yOf(v);
      tri(ctx, g.xOfT(rows[i].t), at, r, up, c[p.col], c.surface);
    }
    return;
  }
  if (p.style === "dots") {
    const r = Math.max(1.2, Math.min(2.6, g.bw / 3));
    for (let i = a; i <= b; i++) {
      const v = p.s[i];
      if (v == null) continue;
      const d = p.dir?.[i];
      ctx.fillStyle = d == null ? c[p.col] : d > 0 ? c.up : c.down;
      ctx.beginPath();
      ctx.arc(g.xOfT(rows[i].t), yOf(v), r, 0, Math.PI * 2);
      ctx.fill();
    }
    return;
  }
  if (p.style === "trend") {
    // One pass per color: where the trend turns, the other color's gap breaks the line.
    for (const side of [1, -1]) {
      const s = p.s.map((v, i) => (v != null && ((p.dir?.[i] ?? 1) > 0 ? 1 : -1) === side ? v : null));
      line(ctx, g, rows, s, side > 0 ? c.up : c.down, p.width ?? 1.5, p.dash, yOf);
    }
    return;
  }
  line(ctx, g, rows, p.s, c[p.col], p.width ?? 1.5, p.dash, yOf, p.brk ? (i) => !!p.brk![i] : undefined, p.style === "step");
}

/** The price as the visitor picked to see it. */
function drawBars(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const bars = s.bars;
  const p = g.price;
  if (s.kind === "line" || s.kind === "area") {
    ctx.beginPath();
    for (let i = g.i0; i <= g.i1; i++) {
      const x = g.xOfT(bars[i].t), y = g.yOf(bars[i].c);
      if (i === g.i0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = c.accent;
    ctx.lineWidth = 2;
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.lineWidth = 1;
    if (s.kind === "area") {
      ctx.lineTo(g.xOfT(bars[g.i1].t), p.top + p.h);
      ctx.lineTo(g.xOfT(bars[g.i0].t), p.top + p.h);
      ctx.closePath();
      const gr = ctx.createLinearGradient(0, p.top, 0, p.top + p.h);
      gr.addColorStop(0, c.accent);
      gr.addColorStop(1, "transparent");
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = gr;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    return;
  }
  const bw = g.bw;
  for (let i = g.i0; i <= g.i1; i++) {
    const k = bars[i];
    const x = Math.round(g.xOfT(k.t)) + 0.5;
    const yh = g.yOf(k.h), yl = g.yOf(k.l), yo = g.yOf(k.o), yc = g.yOf(k.c);
    if (s.kind === "bars") {
      // A tick left at the open, right at the close.
      const col = k.c > k.o ? c.up : k.c < k.o ? c.down : c.ink3;
      const tk = Math.max(2, Math.min(7, bw / 2));
      ctx.strokeStyle = col;
      ctx.lineWidth = bw >= 6 ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(x, yh);
      ctx.lineTo(x, yl);
      ctx.moveTo(x - tk, Math.round(yo) + 0.5);
      ctx.lineTo(x, Math.round(yo) + 0.5);
      ctx.moveTo(x, Math.round(yc) + 0.5);
      ctx.lineTo(x + tk, Math.round(yc) + 0.5);
      ctx.stroke();
      ctx.lineWidth = 1;
      continue;
    }
    const y1 = Math.min(yo, yc), y2 = Math.max(yo, yc);
    const bh = Math.max(1, y2 - y1);
    if (s.kind === "hollow") {
      // Colored by the close before; hollow when it closed above its open.
      const prev = i > 0 ? bars[i - 1].c : k.o;
      const col = k.c >= prev ? c.up : c.down;
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      const hollow = k.c >= k.o && bw >= 4;
      ctx.beginPath();
      ctx.moveTo(x, yh);
      ctx.lineTo(x, hollow ? y1 : yl);
      if (hollow) {
        ctx.moveTo(x, y1 + bh);
        ctx.lineTo(x, yl);
      }
      ctx.stroke();
      if (hollow) ctx.strokeRect(Math.round(x - bw / 2) + 0.5, Math.round(y1) + 0.5, Math.max(1, Math.round(bw) - 1), Math.max(1, Math.round(bh) - 1));
      else if (bw >= 2) ctx.fillRect(x - bw / 2, y1, bw, bh);
      continue;
    }
    const col = k.c > k.o ? c.up : k.c < k.o ? c.down : c.ink3;
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(x, yh);
    ctx.lineTo(x, yl);
    ctx.stroke();
    if (bw >= 4) {
      roundRect(ctx, x - bw / 2, y1, bw, bh, Math.min(2, bw / 4));
      ctx.fill();
    } else if (bw >= 2) ctx.fillRect(x - bw / 2, y1, bw, bh);
  }
}

/** The highest and the lowest price in view, each with a short leader. */
function drawHighLow(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const bars = s.bars;
  const closes = s.kind === "line" || s.kind === "area";
  let hi = -Infinity, lo = Infinity, hiI = -1, loI = -1;
  const first = Math.max(g.i0, 0);
  for (let i = first; i <= g.i1; i++) {
    const x = g.xOfT(bars[i].t);
    if (x < 0 || x > g.plotW) continue;
    const h = closes ? bars[i].c : bars[i].h, l = closes ? bars[i].c : bars[i].l;
    if (h > hi) {
      hi = h;
      hiI = i;
    }
    if (l < lo) {
      lo = l;
      loI = i;
    }
  }
  if (hiI < 0 || hi === lo) return;
  ctx.font = FONT();
  ctx.fillStyle = c.ink2;
  ctx.strokeStyle = c.ink3;
  ctx.textBaseline = "middle";
  for (const [i, v] of [[hiI, hi], [loI, lo]] as const) {
    const x = g.xOfT(bars[i].t), y = Math.round(g.yOf(v)) + 0.5;
    const text = s.fmt(v);
    const right = x + 18 + ctx.measureText(text).width < g.plotW - 4;
    const x2 = right ? x + 10 : x - 10;
    ctx.beginPath();
    ctx.moveTo(x + (right ? 3 : -3), y);
    ctx.lineTo(x2, y);
    ctx.stroke();
    ctx.textAlign = right ? "left" : "right";
    ctx.fillText(text, x2 + (right ? 3 : -3), y);
  }
}

function markSize(usd: number): number {
  return Math.max(3.5, Math.min(8, 3 + 1.4 * Math.log10(Math.max(1, usd / 50))));
}

function tri(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, up: boolean, fill: string, ring: string) {
  ctx.beginPath();
  if (up) {
    ctx.moveTo(x, y);
    ctx.lineTo(x - r, y + r * 1.6);
    ctx.lineTo(x + r, y + r * 1.6);
  } else {
    ctx.moveTo(x, y);
    ctx.lineTo(x - r, y - r * 1.6);
    ctx.lineTo(x + r, y - r * 1.6);
  }
  ctx.closePath();
  ctx.lineWidth = 2;
  ctx.strokeStyle = ring;
  ctx.stroke();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 1;
}

function line(
  ctx: CanvasRenderingContext2D,
  g: Geo,
  rows: Candle[],
  sr: Series,
  color: string,
  width: number,
  dash?: number[],
  y?: (v: number) => number,
  brk?: (i: number) => boolean, // start a new stroke here (VWAP's daily reset)
  steps?: boolean, // flat to each candle, then up or down
) {
  const yOf = y ?? g.yOf;
  ctx.beginPath();
  let on = false, py = 0;
  for (let i = Math.max(0, g.i0 - 1); i <= Math.min(rows.length - 1, g.i1 + 1); i++) {
    const v = sr[i];
    if (v == null) {
      on = false;
      continue;
    }
    const x = g.xOfT(rows[i].t), yy = yOf(v);
    if (!on || brk?.(i)) {
      ctx.moveTo(x, yy);
      on = true;
    } else {
      if (steps) ctx.lineTo(x, py);
      ctx.lineTo(x, yy);
    }
    py = yy;
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.setLineDash(dash ?? []);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

type DrawColors = Pick<Colors, "ink" | "accent" | "ind1" | "ind2" | "up" | "down">;
export function drawColor(d: Drawing, c: DrawColors): string {
  return c[d.color ?? "ink"] || c.ink;
}
const dashOf = (d: Drawing) => (d.dash === "dash" ? [7, 5] : d.dash === "dot" ? [1.5, 3.5] : []);

/** A point's x: drawings keep a time, the middle of a candle when snapped. */
const px = (g: Geo, p: Pt) => g.xOfT(p.t - g.step / 2);

/** Where a ray from a through b leaves the plot. */
export function rayEnd(g: Geo, ax: number, ay: number, bx: number, by: number): [number, number] {
  const dx = bx - ax, dy = by - ay;
  if (Math.abs(dx) < 1e-6) return [bx, dy >= 0 ? g.price.top + g.price.h : g.price.top];
  const k = Math.max(1, ((dx > 0 ? g.plotW : 0) - ax) / dx);
  return [ax + k * dx, ay + k * dy];
}

export type Seg = [number, number, number, number];

/** The lines drawing d puts on the price pane, its labels included: what a
 * bar over the chart should keep off. A box's middle stands in for its inside.
 * One of TradeCanvas's tools: the box round its points, on frame f. */
export function drawnSegments(g: Geo, d: Drawing, f: () => TcFrame): Seg[] {
  if (d.kind === "tc") return tcSegments(f(), d);
  if (d.kind === "hline") {
    const y = g.yOf(d.a.p);
    return [[0, y, g.plotW, y]];
  }
  if (!isTwoPoint(d)) {
    const x = px(g, d.a);
    return [[x, g.price.top, x, g.price.top + g.price.h]];
  }
  const ax = px(g, d.a), ay = g.yOf(d.a.p), bx = px(g, d.b), by = g.yOf(d.b.p);
  if (d.kind === "trend") return [[ax, ay, bx, by]];
  if (d.kind === "ray") return [[ax, ay, ...rayEnd(g, ax, ay, bx, by)]];
  const x0 = Math.min(ax, bx), x1 = Math.max(ax, bx), y0 = Math.min(ay, by), y1 = Math.max(ay, by);
  if (d.kind === "rect") return [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0], [x0, (y0 + y1) / 2, x1, (y0 + y1) / 2]];
  const fx1 = Math.max(x1, x0 + 40);
  const out: Seg[] = [[ax, ay, bx, by]];
  for (const k of FIB_LEVELS) {
    const y = g.yOf(fibPrice(d.a, d.b, k));
    out.push([x0, y, fx1, y], [x0 + 4, y - 8, x0 + 110, y - 8]);
  }
  return out;
}

/** Does (x, y) touch drawing d (within 6 px)? */
export function hitDrawing(g: Geo, d: Drawing, x: number, y: number): boolean {
  if (d.kind === "hline") return Math.abs(g.yOf(d.a.p) - y) <= 6;
  if (d.kind === "vline") return Math.abs(px(g, d.a) - x) <= 6;
  if (!isTwoPoint(d)) return false;
  const ax = px(g, d.a), ay = g.yOf(d.a.p), bx = px(g, d.b), by = g.yOf(d.b.p);
  if (d.kind === "trend") return distToSegment(x, y, ax, ay, bx, by) <= 6;
  if (d.kind === "ray") {
    const [ex, ey] = rayEnd(g, ax, ay, bx, by);
    return distToSegment(x, y, ax, ay, ex, ey) <= 6;
  }
  const x0 = Math.min(ax, bx) - 6, x1 = Math.max(ax, bx) + 6;
  if (d.kind === "rect") return x >= x0 && x <= x1 && y >= Math.min(ay, by) - 6 && y <= Math.max(ay, by) + 6;
  // A Fibonacci retracement: any of its levels, or a level's label above it.
  if (x < x0 || x > Math.max(x1, x0 + 116)) return false;
  return FIB_LEVELS.some((k) => {
    const ly = g.yOf(fibPrice(d.a, d.b, k));
    return (x <= Math.max(x1, x0 + 40) && Math.abs(ly - y) <= 6) || (x <= x0 + 116 && y >= ly - 15 && y <= ly + 2);
  });
}

/** One of a selected drawing's handles under (x, y), if any. */
export function handleAt(g: Geo, d: Drawing, x: number, y: number): "a" | "b" | null {
  if (!isTwoPoint(d)) return null;
  if (Math.hypot(px(g, d.a) - x, g.yOf(d.a.p) - y) <= 8) return "a";
  if (Math.hypot(px(g, d.b) - x, g.yOf(d.b.p) - y) <= 8) return "b";
  return null;
}

function handle(ctx: CanvasRenderingContext2D, x: number, y: number, col: string, c: Colors) {
  ctx.beginPath();
  ctx.arc(x, y, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = c.surface;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = col;
  ctx.setLineDash([]);
  ctx.stroke();
}

function drawDrawing(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, d: Drawing, selected: boolean, c: Colors) {
  const col = drawColor(d, c);
  const width = selected ? 2.5 : 1.5;
  ctx.strokeStyle = col;
  ctx.lineWidth = width;
  ctx.setLineDash(dashOf(d));
  ctx.beginPath();
  if (d.kind === "hline") {
    const y = Math.round(g.yOf(d.a.p)) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.stroke();
  } else if (isTwoPoint(d)) {
    const ax = px(g, d.a), ay = g.yOf(d.a.p);
    const bx = px(g, d.b), by = g.yOf(d.b.p);
    if (d.kind === "trend" || d.kind === "ray") {
      const [ex, ey] = d.kind === "ray" ? rayEnd(g, ax, ay, bx, by) : [bx, by];
      ctx.moveTo(ax, ay);
      ctx.lineTo(ex, ey);
      ctx.stroke();
    } else if (d.kind === "rect") {
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.1;
      ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
      ctx.globalAlpha = 1;
      ctx.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    } else {
      // Fibonacci: a level per ratio between the two points' times, the
      // 0.382 to 0.618 zone shaded, the move itself dashed.
      const x0 = Math.min(ax, bx), x1 = Math.max(Math.max(ax, bx), x0 + 40);
      const y382 = g.yOf(fibPrice(d.a, d.b, 0.382)), y618 = g.yOf(fibPrice(d.a, d.b, 0.618));
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.08;
      ctx.fillRect(x0, Math.min(y382, y618), x1 - x0, Math.abs(y618 - y382));
      ctx.globalAlpha = 1;
      ctx.lineWidth = selected ? 2 : 1;
      ctx.font = FONT();
      ctx.textBaseline = "bottom";
      ctx.textAlign = "left";
      for (const k of FIB_LEVELS) {
        const v = fibPrice(d.a, d.b, k);
        const y = Math.round(g.yOf(v)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x0, y);
        ctx.lineTo(x1, y);
        ctx.stroke();
        ctx.fillStyle = c.ink2;
        ctx.fillText(`${k} (${s.fmt(v)})`, x0 + 4, y - 2);
      }
      ctx.setLineDash([3, 4]);
      ctx.globalAlpha = 0.6;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(bx, by);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    if (selected) {
      handle(ctx, ax, ay, col, c);
      handle(ctx, bx, by, col, c);
    }
  }
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
}

/** Time lines run through every pane, their time tagged on the axis. */
function drawVlines(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const list = s.drawings.filter((d): d is OnePoint => d.kind === "vline");
  if (s.draft?.kind === "vline") list.push(s.draft);
  for (const d of list) {
    const x = Math.round(px(g, d.a)) + 0.5;
    if (x < 0 || x > g.plotW) continue;
    const col = drawColor(d, c);
    const sel = d.id === s.selected || d === s.draft;
    ctx.strokeStyle = col;
    ctx.lineWidth = sel ? 2.5 : 1.5;
    ctx.setLineDash(dashOf(d));
    ctx.beginPath();
    ctx.moveTo(x, g.panes[0].top);
    ctx.lineTo(x, g.axisY);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
    ctx.font = FONT_B();
    const text = fullTime(d.a.t - g.step / 2, g.step < 86400 ? 60 : g.step);
    const tw = ctx.measureText(text).width + 12;
    const tx = Math.max(0, Math.min(g.plotW - tw, x - tw / 2));
    ctx.fillStyle = col;
    roundRect(ctx, tx, g.axisY + 2, tw, 18, 4);
    ctx.fill();
    ctx.fillStyle = inkOn(col);
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(text, tx + 6, g.axisY + 11.5);
    ctx.font = FONT();
  }
}

function drawMeasure(ctx: CanvasRenderingContext2D, g: Geo, m: { a: Pt; b: Pt }, c: Colors) {
  const ax = g.xOfT(m.a.t - g.step / 2), ay = g.yOf(m.a.p);
  const bx = g.xOfT(m.b.t - g.step / 2), by = g.yOf(m.b.p);
  const upMove = m.b.p >= m.a.p;
  const col = upMove ? c.up : c.down;
  ctx.fillStyle = col;
  ctx.globalAlpha = 0.12;
  ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
  ctx.globalAlpha = 1;
  ctx.strokeStyle = col;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.setLineDash([]);
  // The numbers, in a box by the end point (text in ink, the box neutral).
  const pct = m.a.p > 0 ? m.b.p / m.a.p - 1 : 0;
  const bars = Math.round((m.b.t - m.a.t) / g.step);
  const secs = Math.abs(m.b.t - m.a.t);
  const text = `${upMove ? "▲" : "▼"} ${pct >= 0 ? "+" : "−"}${Math.abs(pct * 100).toFixed(2)}%  ·  ${Math.abs(bars)} bars, ${dur(secs)}`;
  ctx.font = FONT_B();
  const tw = ctx.measureText(text).width + 14;
  let x = bx + 8, y = by + (upMove ? -26 : 8);
  if (x + tw > g.plotW - 4) x = bx - tw - 8;
  y = Math.max(g.price.top + 2, Math.min(g.price.top + g.price.h - 22, y));
  ctx.fillStyle = c.surface2;
  roundRect(ctx, x, y, tw, 20, 5);
  ctx.fill();
  ctx.strokeStyle = col;
  ctx.stroke();
  ctx.fillStyle = c.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 7, y + 10.5);
  ctx.font = FONT();
}

function dur(secs: number): string {
  if (secs < 3600) return `${Math.round(secs / 60)} min`;
  if (secs < 86400 * 2) return `${(secs / 3600).toFixed(secs < 36000 ? 1 : 0)} h`;
  return `${(secs / 86400).toFixed(1)} d`;
}

function drawSub(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors, p: Pane) {
  const { rows } = s;
  const sc = subScale(p);
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  const label = (v: number, text: string) => {
    const y = Math.round(sc.y(v)) + 0.5;
    if (y < p.top + 4 || y > p.top + p.h - 4) return;
    ctx.strokeStyle = c.grid;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.stroke();
    ctx.fillStyle = c.ink3;
    ctx.fillText(text, g.plotW + 8, y);
  };
  if (p.kind === "vol") {
    const top = p.manual ? niceTicks(Math.max(0, p.lo), p.hi, 2) : [p.hi / 1.08];
    for (const v of top) if (v > 0) label(v, fmtVol(s.unit, v));
    ctx.save();
    clip(ctx, g, p);
    const bw = Math.max(1, g.bw);
    const base = sc.y(0);
    ctx.globalAlpha = 0.5;
    for (let i = g.i0; i <= g.i1; i++) {
      const k = rows[i];
      if (!k.v) continue;
      const y = sc.y(k.v);
      ctx.fillStyle = k.c >= k.o ? c.up : c.down;
      ctx.fillRect(g.xOfT(k.t) - bw / 2, Math.min(y, base), bw, Math.max(1, Math.abs(base - y)));
    }
    ctx.globalAlpha = 1;
    ctx.restore();
    return;
  }
  const def = p.kind !== "price" ? STUDY[p.kind] : undefined;
  const out = p.kind !== "price" ? s.studies[p.kind] : undefined;
  if (!def || !out) return;
  // Not enough candles yet for a first value in view: say so, in the pane.
  let any = false;
  const main = out.plots[0];
  for (let i = Math.max(0, g.i0); i <= Math.min(g.i1, main.s.length - 1) && !any; i++) any = main.s[i] != null;
  if (!any) {
    ctx.fillStyle = c.ink3;
    ctx.textAlign = "center";
    const n = def.need?.(s.params);
    ctx.fillText(`${def.name(s.params)}${n ? ` needs ${n} candles` : " has no value here"}: zoom out, or pick a smaller candle`, g.plotW / 2, p.top + p.h / 2);
    return;
  }
  // Guide levels (or round values), a zero line, the zone between levels.
  if (def.levels) for (const v of def.levels) label(v, String(v));
  else {
    const t = niceTicks(p.lo, p.hi, 2);
    // A lone tick sizes its decimals by its own size (50, not 50.0000).
    const d = t.length > 1 ? t[1] - t[0] : Math.abs(t[0] ?? 0) || p.hi - p.lo;
    for (const v of t) label(v, def.fmt === "price" ? s.fmtTick(v, d) : fmtVal(def.fmt, v, s));
  }
  ctx.save();
  clip(ctx, g, p);
  if (def.zone) {
    const [a, b] = def.zone;
    ctx.fillStyle = c.ink;
    ctx.globalAlpha = 0.04;
    ctx.fillRect(0, Math.min(sc.y(a), sc.y(b)), g.plotW, Math.abs(sc.y(a) - sc.y(b)));
    ctx.globalAlpha = 1;
  }
  const zero = sc.y(0);
  if (def.zero && zero > p.top && zero < p.top + p.h) {
    ctx.strokeStyle = c.axis;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(zero) + 0.5);
    ctx.lineTo(g.plotW, Math.round(zero) + 0.5);
    ctx.stroke();
  }
  if (out.draw) {
    drawTc(ctx, g, s, c, out, { top: p.top + 4, h: p.h - 8, lo: p.lo, hi: p.hi, log: false });
    ctx.restore();
    return;
  }
  if (out.band) band(ctx, g, rows, out.band.up, out.band.lo, c.ink, 0.05, sc.y);
  // Bars first, the lines over them.
  const bw = Math.max(1, g.bw);
  for (const pl of out.plots) {
    if (pl.style !== "hist") continue;
    ctx.globalAlpha = 0.5;
    for (let i = g.i0; i <= Math.min(g.i1, pl.s.length - 1); i++) {
      const v = pl.s[i];
      if (v == null) continue;
      const y = sc.y(v);
      const d = pl.dir?.[i];
      ctx.fillStyle = pl.mono ? c[pl.col] : d != null ? (d > 0 ? c.up : c.down) : v >= 0 ? c.up : c.down;
      ctx.fillRect(g.xOfT(rows[i].t) - bw / 2, Math.min(y, zero), bw, Math.max(1, Math.abs(zero - y)));
    }
    ctx.globalAlpha = 1;
  }
  for (const pl of out.plots) if (pl.style !== "hist") plot(ctx, g, rows, pl, c, sc.y);
  ctx.restore();
}

function drawCrosshair(ctx: CanvasRenderingContext2D, g: Geo, s: Scene, c: Colors) {
  const hv = s.hover;
  if (!hv || !s.rows[hv.i]) return;
  const x = Math.round(g.xOfT(s.rows[hv.i].t)) + 0.5;
  ctx.strokeStyle = c.ink2;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(x, g.panes[0].top);
  ctx.lineTo(x, g.axisY);
  ctx.stroke();
  const pane = g.panes.find((p) => hv.y >= p.top && hv.y <= p.top + p.h);
  if (pane) {
    const y = Math.round(hv.y) + 0.5;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(g.plotW, y);
    ctx.stroke();
    ctx.setLineDash([]);
    let text: string;
    if (pane.kind === "price") text = s.fmt(g.pOf(hv.y));
    else {
      const v = subScale(pane).v(hv.y);
      text = pane.kind === "vol" ? fmtVol(s.unit, Math.max(0, v)) : fmtVal(STUDY[pane.kind].fmt, v, s);
    }
    tag(ctx, text, g.plotW + 2, hv.y, c.surface3, c.ink);
    if (pane.kind === "price" && s.plus) {
      const bx = g.plotW - PLUS_OFF, by = Math.round(hv.y) - 8;
      ctx.fillStyle = c.surface3;
      roundRect(ctx, bx, by, 16, 16, 4);
      ctx.fill();
      ctx.strokeStyle = c.ink2;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.strokeStyle = c.ink;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(bx + 8, by + 4);
      ctx.lineTo(bx + 8, by + 12);
      ctx.moveTo(bx + 4, by + 8);
      ctx.lineTo(bx + 12, by + 8);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }
  ctx.setLineDash([]);
  // The time, on the time axis.
  const t = s.rows[hv.i].t;
  ctx.font = FONT_B();
  const text = fullTime(t, g.step);
  const tw = ctx.measureText(text).width + 12;
  const tx = Math.max(0, Math.min(g.plotW - tw, x - tw / 2));
  ctx.fillStyle = c.surface3;
  roundRect(ctx, tx, g.axisY + 2, tw, 18, 4);
  ctx.fill();
  ctx.fillStyle = c.ink;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, tx + 6, g.axisY + 11.5);
  ctx.font = FONT();
  if (s.kind === "line" || s.kind === "area") {
    ctx.beginPath();
    ctx.arc(x, g.yOf(s.rows[hv.i].c), 4, 0, Math.PI * 2);
    ctx.fillStyle = c.accent;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = c.surface;
    ctx.stroke();
    ctx.lineWidth = 1;
  }
}

/** White or near-black text, whichever reads better on `bg` (#rrggbb). */
export function inkOn(bg: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(bg.trim());
  if (!m) return "#ffffff";
  const n = parseInt(m[1], 16);
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  // Contrast with white is 1.05/(L+.05); with #0a0b0d about (L+.05)/.054.
  return 1.05 / (L + 0.05) >= (L + 0.05) / 0.054 ? "#ffffff" : "#0a0b0d";
}

export function tag(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, bg: string, fg: string, sub?: string) {
  ctx.font = FONT_B();
  let tw = ctx.measureText(text).width;
  if (sub) {
    ctx.font = FONT_S();
    tw = Math.max(tw, ctx.measureText(sub).width);
    ctx.font = FONT_B();
  }
  ctx.fillStyle = bg;
  roundRect(ctx, x, y - 9, tw + 12, sub ? 30 : 18, 4);
  ctx.fill();
  ctx.fillStyle = fg;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + 6, y + 0.5);
  if (sub) {
    ctx.font = FONT_S();
    ctx.globalAlpha = 0.85;
    ctx.fillText(sub, x + 6, y + 13);
    ctx.globalAlpha = 1;
  }
  ctx.font = FONT();
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** A time-axis label: the day at midnight (and for day ticks), else the clock. */
function timeTick(t: number, step: number): string {
  const d = new Date(t * 1000);
  // Months: the month, and the year at its turn (as TradingView labels them).
  if (step >= 30 * 86400) return d.getMonth() === 0 ? String(d.getFullYear()) : MONTHS[d.getMonth()];
  if (step >= 86400 || (d.getHours() === 0 && d.getMinutes() === 0)) return `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return hm(d);
}

export function fullTime(t: number, step: number): string {
  const d = new Date(t * 1000);
  const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return step >= 86400 ? `${day} ${d.getFullYear()}` : `${day}, ${hm(d)}`;
}

export function shortTime(t: number, withDay: boolean): string {
  const d = new Date(t * 1000);
  return withDay ? `${MONTHS[d.getMonth()]} ${d.getDate()}, ${hm(d)}` : hm(d);
}
