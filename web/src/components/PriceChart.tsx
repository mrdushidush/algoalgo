"use client";

// A market's price chart, drawn on our own canvas (no chart library), meant
// to feel like TradingView: candles (or hollow candles, bars, Heikin Ashi, a
// line, an area) from AlgoAlgo's API for an Algorand asset or from
// Hyperliquid for an "hl:" market (useCandles.ts), the newest following the
// live feed with a countdown to its close. Drag to pan, wheel or pinch to zoom
// (older candles load as the view reaches them), drag the price axis to
// stretch it, log scale, intervals 1m to 1D (15m and 4h are summed here),
// indicators with settings (MA, EMA, Bollinger, VWAP on the price; volume,
// RSI, MACD in panes of their own), drawings (our lines, rays, Fibonacci,
// rectangles, and TradeCanvas's other 69 tools in the toolbar's groups;
// styled, locked, undone, kept per coin in this browser), price alerts, a
// right-click menu, a symbol search, full screen and a PNG. Its bar
// bookmarks the market and opens the bookmarks panel, which stays at hand in
// full screen to switch markets without leaving it (lib/chart/full.ts).
// Like TradingView, the view moves both ways: a drag pans the time and the
// pane's values (auto-scale stays on until a drag goes up or down), the
// newest candle can be pulled left of the right edge, and every pane's axis
// can be dragged or wheeled to stretch it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addAlert, moveAlert, removeAlert, useAlerts } from "@/lib/chart/alerts";
import { CHART_KINDS, fillGaps, heikinAshi, INTERVALS, withLive, type Candle, type ChartKind, type IntervalKey } from "@/lib/chart/candles";
import { isTwoPoint, newId, useDrawings, type Drawing, type Pt, type TcDrawing, type TwoPoint, type TwoPointKind } from "@/lib/chart/drawings";
import { fmtUnit, UNITS, unitOf, withUnit } from "@/lib/chart/fmt";
import { cleanParams, type Series } from "@/lib/chart/indicators";
import {
  COL_VAR, hasSettings, MENU_GROUPS, paneRange, shifted, STUDIES, STUDY, tcLook,
  type ColKey, type IndKey, type Plot, type StudyDef, type StudyOut, type StudyParams,
} from "@/lib/chart/studies";
import { cleanTc } from "@/lib/chart/tc";
import {
  defaultOptions, freehand, isTcTool, TcMaker, tcHandleAt, tcHint, tcHit, tcMoveHandle, tcPixel, tcPoint, tcShift, tcType, textFirst, withOptions,
  type TcFrame,
} from "@/lib/chart/tcdraw";
import { baseFor, useCandles, useFloor, windowStart, type Unit } from "@/lib/chart/useCandles";
import type { Mark } from "@/lib/bookmarks";
import { dropCarry, fullCarried } from "@/lib/chart/full";
import { asaOf, isHl, type MarketKey } from "@/lib/market";
import { fmtPct, fmtUsd, smallNumber } from "@/lib/format";
import { getPrefs, setPrefs, usePrefs } from "@/lib/prefs";
import { unlockAudio } from "@/lib/sound";
import { API_URL } from "@/lib/store";
import { BookmarkButton, PanelToggle } from "./Bookmarks";
import { AlertsPanel, plainPrice } from "./chart/AlertsPanel";
import {
  BellIcon,
  CameraIcon,
  CaretIcon,
  CHART_TYPES,
  DrawSettings,
  drawingName,
  DrawTools,
  Floating,
  FullIcon,
  GearIcon,
  IndSettings,
  KIND_NAMES,
  LgActs,
  LgLine,
  LiveIcon,
  Menu,
  SearchIcon,
  StyleBar,
  type Place,
  type MenuItem,
  type Tool,
} from "./chart/parts";
import {
  drawChart,
  drawFrame,
  drawnSegments,
  fmtVal,
  fmtVol,
  fullTime,
  GAP,
  handleAt,
  hitDrawing,
  PAD_B,
  PAD_R,
  PAD_T,
  PLUS_OFF,
  readColors,
  shortTime,
  type Geo,
  type Hover,
  type Marks,
  type Pane,
  type PaneKind,
  type Scene,
  type Seg,
  type Studies,
} from "./chart/render";
import { SymbolSearch } from "./chart/SymbolSearch";

export type { Unit };
export { fmtUnit };

const PRESETS = [
  { k: "1H", span: 3600, iv: "1m", over: "over the last hour" },
  { k: "6H", span: 6 * 3600, iv: "5m", over: "over 6 hours" },
  { k: "1D", span: 86400, iv: "5m", over: "over the day" },
  { k: "1W", span: 7 * 86400, iv: "1h", over: "over the week" },
  { k: "1M", span: 30 * 86400, iv: "4h", over: "over the month" },
  { k: "All", span: 0, iv: "", over: "since our data starts" },
] as const;
type PresetKey = (typeof PRESETS)[number]["k"];

const ON_PRICE = STUDIES.filter((d) => d.where === "price");
const IN_PANES = STUDIES.filter((d) => d.where === "pane");

const RIGHT_PAD = 4; // empty candles right of the newest, by default
const FUTURE = 0.85; // the newest candle can be pulled this far left (share of the plot)
const V_ENGAGE = 10; // px a drag must go up or down before it moves the values too
const MIN_BARS = 10;
const MIN_SPACING = 1; // pixels per candle, zoomed all the way out
const MAX_SPACING = 40;

/** right = null: follow the newest candle, `pad` candles of empty space
 * right of it; else the time at the right edge, held. */
type View = { span: number; right: number | null; pad: number };
type Scale = { lo: number; hi: number };
type Scales = Partial<Record<PaneKind, Scale>>;
type Swap = { ts: number; side: "buy" | "sell"; usd: number | null };
type Drag =
  // vy0: where the drag began moving the pane's values (null: not yet); free: it may (not a touch on the page, which scrolls it)
  | { kind: "pan"; x0: number; y0: number; R0: number; span: number; pane: PaneKind; lo0: number; hi0: number; vy0: number | null; free: boolean; touch: boolean }
  | { kind: "yscale"; pane: PaneKind; y0: number; lo0: number; hi0: number }
  | { kind: "xscale"; x0: number; span0: number; R0: number; live: boolean }
  | { kind: "pinch"; d0: number; span0: number; R0: number; mid0: number; live: boolean }
  | { kind: "draw"; tool: TwoPointKind; a: Pt; x0: number; y0: number }
  | { kind: "measure"; a: Pt; x0: number; y0: number }
  | { kind: "move"; orig: Drawing; x0: number; y0: number }
  | { kind: "point"; orig: TwoPoint; which: "a" | "b"; x0: number; y0: number }
  // One of TradeCanvas's tools being drawn (first: this press placed its first point), or one of its handles dragged.
  | { kind: "tcdraw"; x0: number; y0: number; first: boolean }
  | { kind: "tcpoint"; orig: TcDrawing; i: number; x0: number; y0: number }
  | { kind: "alert"; id: string; x0: number; y0: number };
type Pop = { k: "ind" | "type" | "alerts"; left: number };
type CMenu = { x: number; y: number; t: number; price: number | null; hit: string | null; alert: string | null };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const isTwo = (t: Tool): t is TwoPointKind => t === "trend" || t === "ray" || t === "fib" || t === "rect";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function clampSpan(span: number, plotW: number, step: number): number {
  const lo = Math.max(MIN_BARS, plotW / MAX_SPACING) * step;
  const hi = Math.max(lo, (plotW / MIN_SPACING) * step);
  return clamp(span, lo, hi);
}

/** The finest interval that shows `span` in at most `bars` candles. */
function intervalFor(span: number, bars: number): IntervalKey {
  return (INTERVALS.find((x) => span / x.step <= bars) ?? INTERVALS[INTERVALS.length - 1]).k;
}

/** Time left in the current candle: m:ss, or h:mm:ss. */
function fmtLeft(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${two(m)}:${two(ss)}` : `${two(m)}:${two(ss)}`;
}

export function PriceChart({
  sym,
  ticker,
  live,
  unit,
  onUnit,
  bookmark,
}: {
  sym: MarketKey;
  ticker: string;
  /** The live price in the unit shown (and others, if at hand). */
  live: Partial<Record<Unit, number | null>>;
  unit: Unit;
  onUnit: (u: Unit) => void;
  /** What the bar's bookmark star keeps: the page's market (and pair). */
  bookmark: Mark;
}) {
  const prefs = usePrefs();
  const kind: ChartKind = CHART_KINDS.includes(prefs.chartKind) ? prefs.chartKind : "candles";
  const log = prefs.chartLog;
  const inds = useMemo(() => new Set(prefs.chartInd as IndKey[]), [prefs.chartInd]);
  const hidden = useMemo(() => new Set(prefs.chartHidden as IndKey[]), [prefs.chartHidden]);
  const params = useMemo<StudyParams>(() => ({ ...cleanParams(prefs.chartParams), tc: cleanTc(prefs.chartTc) }), [prefs.chartParams, prefs.chartTc]);
  const hideDraw = prefs.chartHideDraw;
  const [preset, setPreset] = useState<PresetKey | null>("1D");
  const [ivKey, setIvKey] = useState<IntervalKey>("5m");
  const iv = INTERVALS.find((x) => x.k === ivKey)!;
  const step = iv.step;
  const hl = isHl(sym);
  const fetchBase = baseFor(sym, iv); // the interval its candles are fetched at
  const [view, setView] = useState<View>({ span: 86400, right: null, pad: RIGHT_PAD });
  // Each pane's scale as the visitor set it (absent: auto).
  const [scales, setScales] = useState<Scales>({});
  const manual = scales.price ?? null;
  const setScale = (k: PaneKind, v: Scale | null) =>
    setScales((was) => {
      const next = { ...was };
      if (v) next[k] = v;
      else delete next[k];
      return next;
    });
  const [tool, setTool] = useState<Tool>("cursor");
  const [selected, setSelected] = useState<string | null>(null);
  const [selAlert, setSelAlert] = useState<string | null>(null);
  const [draft, setDraft] = useState<Drawing | null>(null);
  const [pending, setPending] = useState<Pt | null>(null);
  // One of TradeCanvas's tools being drawn (its points so far; draft shows it).
  const maker = useRef(new TcMaker());
  // A text or note just placed: the style bar puts the cursor in its text.
  const [textFor, setTextFor] = useState<string | null>(null);
  // The drawing whose own settings are open.
  const [drawEdit, setDrawEdit] = useState<string | null>(null);
  const [measure, setMeasure] = useState<{ a: Pt; b: Pt } | null>(null);
  const [moving, setMovingState] = useState<Drawing | null>(null);
  const [movingAlert, setMovingAlert] = useState<{ id: string; price: number } | null>(null);
  // The drawing as last dragged, for the drop: a release can come before the
  // render of the last move (a quick flick), so state alone may be one behind.
  const movingNow = useRef<Drawing | null>(null);
  const setMoving = (d: Drawing | null) => {
    movingNow.current = d;
    setMovingState(d);
  };
  const [hover, setHover] = useState<Hover>(null);
  // Full screen when the last chart was and the visitor switched markets from it.
  const [full, setFull] = useState(fullCarried);
  const fullNow = useRef(full);
  fullNow.current = full;
  const [pop, setPop] = useState<Pop | null>(null);
  const [cmenu, setCmenu] = useState<CMenu | null>(null);
  const [editing, setEditing] = useState<IndKey | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [swaps, setSwaps] = useState<Swap[]>([]);
  const [, setTick] = useState(0);
  const dr = useDrawings(sym);
  const drawings = dr.list;
  const setDrawings = dr.set;
  const alerts = useAlerts();
  const floor = useFloor(sym);
  // How far back this candle size goes (Hyperliquid keeps 5000 of each), and
  // the daily candles, which reach the market's first day.
  const lowest = Math.max(floor, windowStart(sym, fetchBase));
  const lowestAll = Math.max(floor, windowStart(sym, 86400));

  const card = useRef<HTMLElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const popBtn = useRef<HTMLElement | null>(null);
  const alertsBtn = useRef<HTMLButtonElement>(null);

  // The clock: the countdown under the price, and a new candle on the turn.
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, []);

  // A new coin or currency starts from the default view; the price scale
  // returns to auto whenever what it measures changes.
  useEffect(() => {
    setScales({});
    setHover(null);
    setSelected(null);
    setSelAlert(null);
    setMeasure(null);
    setDraft(null);
    setPending(null);
    setCmenu(null);
  }, [sym, unit, log]);

  // --- the range and candle size: the last ones picked, else 1D of 5m ---
  // The range picked last and its span: back at the newest candle with that
  // span (after a pan), the chart is on that range again, and Reset goes there.
  const picked = useRef<{ k: PresetKey; span: number } | null>(null);
  const pickedAt = (span: number) => {
    const p = picked.current;
    return p && Math.abs(span - p.span) <= p.span * 1e-9 ? p.k : null;
  };
  const applyPreset = (k: PresetKey, save: boolean) => {
    const p = PRESETS.find((x) => x.k === k)!;
    const plotW = Math.max(60, size.w - PAD_R);
    let span: number = p.span;
    let ivk: IntervalKey = p.iv as IntervalKey;
    if (k === "All") {
      const now = Date.now() / 1000;
      ivk = intervalFor((now - lowestAll) * 1.05, Math.max(200, plotW / 2));
      const st = INTERVALS.find((x) => x.k === ivk)!.step;
      span = now - lowestAll + (RIGHT_PAD + 3) * st;
    } else if (!save) {
      // Restoring: the candle size picked last, if it suits the range.
      const want = INTERVALS.find((x) => x.k === getPrefs().chartIv);
      if (want && p.span / want.step >= MIN_BARS && p.span / want.step <= 2000) ivk = want.k;
    }
    setIvKey(ivk);
    setView({ span, right: null, pad: RIGHT_PAD });
    setScales({});
    setPreset(k);
    picked.current = { k, span };
    setHover(null);
    if (save) setPrefs({ chartRange: k, chartIv: ivk });
  };
  // "All" set before the market's first day was known (a Hyperliquid market
  // could reach back 13 years until its daily candles say): fit it again.
  useEffect(() => {
    if (preset === "All" && view.right == null) applyPreset("All", false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lowestAll]);
  useEffect(() => {
    const saved = getPrefs().chartRange;
    applyPreset(PRESETS.some((x) => x.k === saved) ? (saved as PresetKey) : "1D", false);
    setTool("cursor");
    setPop(null);
    setSearch(null);
    setEditing(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sym]);

  // --- data ---
  const nowSec = Date.now() / 1000;
  const bucket = Math.floor(nowSec / step);
  const wantFrom = (view.right ?? nowSec) - view.span * 1.3;
  const { rows: real, load, complete } = useCandles(sym, unit, fetchBase, step, wantFrom, floor);
  const livePx = live[unit] ?? null;
  const filled = useMemo(() => fillGaps(real, step), [real, step]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => withLive(filled, livePx, step, Date.now() / 1000), [filled, livePx, step, bucket]);
  const bars = useMemo(() => (kind === "ha" ? heikinAshi(rows) : rows), [rows, kind]);
  const nowPx = livePx ?? rows[rows.length - 1]?.c ?? null;

  // The indicators switched on, and the ones drawn on the price (not hidden with the legend's eye).
  const studies = useMemo<Studies>(() => {
    const out: Studies = {};
    if (!rows.length) return out;
    // Imported overlays each start the series colors one further along, so two never share one.
    let n = 0;
    for (const d of STUDIES) {
      if (!d.calc || !inds.has(d.k)) continue;
      const o = d.calc(rows, params);
      out[d.k] = d.tc && d.where === "price" ? shifted(o, n++) : o;
    }
    return out;
  }, [rows, inds, params]);
  const overlays = useMemo(() => ON_PRICE.filter((d) => d.calc && inds.has(d.k) && !hidden.has(d.k)).map((d) => d.k), [inds, hidden]);

  // Big trades: the coin's latest 100, every 30 s while shown (AlgoAlgo's swaps).
  const tradesOn = inds.has("trades");
  const asa = asaOf(sym);
  useEffect(() => {
    if (!tradesOn || asa == null) return;
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const get = async () => {
      if (!document.hidden) {
        try {
          const res = await fetch(`${API_URL}/v1/assets/${asa}/swaps?limit=100`);
          if (res.ok) {
            const j = (await res.json()) as { swaps: Swap[] };
            if (!dead) setSwaps(j.swaps ?? []);
          }
        } catch {}
      }
      if (!dead) timer = setTimeout(get, 30_000);
    };
    get();
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [asa, tradesOn]);
  const marks = useMemo<Marks | null>(() => {
    if (!tradesOn || !swaps.length) return null;
    // The 25 biggest of them, by value, summed per candle and side.
    const big = swaps.filter((s) => s.usd != null && s.usd > 0).sort((a, b) => b.usd! - a.usd!).slice(0, 25);
    const m: Marks = new Map();
    for (const s of big) {
      const t = Math.floor(s.ts / step) * step;
      const e = m.get(t) ?? { b: 0, bu: 0, s: 0, su: 0 };
      if (s.side === "buy") {
        e.b++;
        e.bu += s.usd!;
      } else {
        e.s++;
        e.su += s.usd!;
      }
      m.set(t, e);
    }
    return m;
  }, [swaps, tradesOn, step]);

  // --- size ---
  const subs = useMemo(() => IN_PANES.filter((d) => inds.has(d.k)).map((d) => d.k), [inds]);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [full]);
  const w = size.w;
  // The price and volume keep their height; the other panes add theirs below.
  const narrow = !!w && w < 600;
  const base = narrow ? 330 : 400;
  const volH = Math.round(base * 0.16);
  const subH = narrow ? 72 : 92;
  const extra = subs.filter((k) => k !== "vol").length;
  const H = full ? Math.max(260, size.h) : base + extra * (subH + GAP);

  // --- geometry ---
  const geo = useMemo<Geo | null>(() => {
    if (!w || !rows.length) return null;
    const plotW = Math.max(60, w - PAD_R);
    let used = PAD_T + PAD_B;
    for (const k of subs) used += (k === "vol" ? volH : subH) + GAP;
    const price: Pane = { kind: "price", top: PAD_T, h: Math.max(80, H - used), lo: 0, hi: 1, manual: !!manual };
    const panes: Pane[] = [price];
    let top = price.top + price.h;
    for (const k of subs) {
      const h = k === "vol" ? volH : subH;
      panes.push({ kind: k, top: top + GAP, h, lo: 0, hi: 1, manual: !!scales[k] });
      top += GAP + h;
    }
    const n = rows.length;
    const t0 = rows[0].t;
    const span = clampSpan(view.span, plotW, step);
    // Following: the newest candle and `pad` empty ones after it (at most
    // FUTURE of the plot); else the time held at the right edge.
    const edge = rows[n - 1].t + step;
    const R = view.right == null ? edge + clamp(view.pad * step, 0, span * FUTURE) : Math.min(view.right, edge + span * FUTURE);
    const spacing = (plotW * step) / span;
    const bw = clamp(Math.floor(spacing * 0.72), 1, 18);
    const i0 = clamp(Math.floor((R - span - t0) / step) - 1, 0, n - 1);
    const i1 = clamp(Math.ceil((R - t0) / step), 0, n - 1);

    // The price range of what's in view, overlays included.
    let lo = Infinity, hi = -Infinity;
    const take = (v: number | null | undefined) => {
      if (v != null && isFinite(v) && v > 0) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    };
    const series: Series[] = [];
    for (const k of overlays) for (const p of studies[k]?.plots ?? []) series.push(p.s);
    const closes = kind === "line" || kind === "area";
    for (let i = i0; i <= i1; i++) {
      const r = bars[i];
      if (closes) take(r.c);
      else {
        take(r.l);
        take(r.h);
      }
      for (const s of series) take(s[i]);
    }
    if (!isFinite(lo)) {
      lo = rows[n - 1].c * 0.99;
      hi = rows[n - 1].c * 1.01;
    }
    // Flat but for rounding (USDC at 0.9999999999999999): a flat line, not
    // that noise stretched over the whole pane.
    if (hi - lo <= hi * 1e-9) {
      lo *= 0.998;
      hi *= 1.002;
    }
    const tr = (p: number) => (log ? Math.log10(Math.max(p, 1e-300)) : p);
    const inv = (v: number) => (log ? 10 ** v : v);
    let L = tr(lo), Hh = tr(hi);
    const pad = (Hh - L) * 0.08;
    L -= pad;
    Hh += pad;
    if (manual) {
      L = manual.lo;
      Hh = manual.hi;
    }
    price.lo = L;
    price.hi = Hh;
    // The lower panes' scales: as set, else what's in view.
    for (const p of panes) {
      if (p.kind === "price") continue;
      let r: [number, number];
      if (p.kind === "vol") {
        let m = 0;
        for (let i = i0; i <= i1; i++) m = Math.max(m, rows[i]?.v ?? 0);
        r = [0, m * 1.08 || 1];
      } else r = paneRange(STUDY[p.kind], studies[p.kind], i0, i1);
      const set = scales[p.kind];
      [p.lo, p.hi] = set ? [set.lo, set.hi] : r;
    }
    const yOf = (p: number) => price.top + (1 - (tr(p) - L) / (Hh - L)) * price.h;
    const pOf = (y: number) => inv(L + (1 - (y - price.top) / price.h) * (Hh - L));
    const xOfT = (t: number) => plotW - ((R - (t + step / 2)) * plotW) / span;
    const tOfX = (x: number) => R - ((plotW - x) * span) / plotW;
    return {
      w, h: H, plotW, panes, price, axisY: H - PAD_B, R, edge, live: view.right == null,
      span, step, t0, spacing, bw, i0, i1, log, lo: L, hi: Hh, xOfT, tOfX, yOf, pOf,
    };
  }, [w, H, volH, subH, rows, bars, subs, view, step, kind, log, manual, scales, studies, overlays]);

  const geoRef = useRef<Geo | null>(geo);
  geoRef.current = geo;

  const shown = useMemo(() => {
    if (hideDraw) return [] as Drawing[];
    const mine = drawings.filter((d) => d.unit === unit);
    return moving ? mine.map((d) => (d.id === moving.id ? moving : d)) : mine;
  }, [drawings, unit, moving, hideDraw]);
  const myAlerts = alerts.filter((a) => a.asset === sym && !a.fired);
  const alertLines = myAlerts
    .filter((a) => a.unit === unit)
    .map((a) => ({ id: a.id, price: movingAlert?.id === a.id ? movingAlert.price : a.price }));
  const selDrawing = selected ? shown.find((d) => d.id === selected) ?? null : null;
  const drawEditD = drawEdit ? (shown.find((d): d is TcDrawing => d.id === drawEdit && d.kind === "tc") ?? null) : null;
  // The cursor goes to a new text's field once; another selection forgets it.
  useEffect(() => {
    if (textFor && selected !== textFor) setTextFor(null);
  }, [selected, textFor]);
  /** Where the bar of a selected drawing (or alert) goes: of a few spots
   * (above it, below it, the pane's corners), the one that covers least of
   * what it draws, so the bar never hides what it styles. */
  const barPlace = (g: Geo, segs: Seg[], cx?: number): Place => (w, h) => {
    const top = g.price.top, bottom = g.price.top + g.price.h;
    const xs = segs.flatMap((q) => [q[0], q[2]]), ys = segs.flatMap((q) => [q[1], q[3]]);
    const fitX = (x: number) => clamp(x, 4, Math.max(4, g.plotW - w - 4));
    const mid = cx ?? (Math.min(...xs) + Math.max(...xs)) / 2;
    const spots = [
      { left: fitX(mid - w / 2), top: Math.min(...ys) - h - 10 },
      { left: fitX(mid - w / 2), top: Math.max(...ys) + 12 },
      { left: fitX(8), top: bottom - h - 8 },
      { left: fitX(g.plotW - w - 48), top: bottom - h - 8 },
      { left: fitX(g.plotW - w - 8), top: top + 6 },
    ].filter((p) => p.top >= top + 2 && p.top + h <= bottom - 2);
    const pts: [number, number][] = [];
    for (const [x1, y1, x2, y2] of segs) {
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 6));
      for (let i = 0; i <= n; i++) pts.push([x1 + ((x2 - x1) * i) / n, y1 + ((y2 - y1) * i) / n]);
    }
    let best = spots[0] ?? { left: fitX(mid - w / 2), top: top + 6 }, least = Infinity;
    for (const p of spots) {
      let n = 0;
      for (const [x, y] of pts) if (x >= p.left - 6 && x <= p.left + w + 6 && y >= p.top - 6 && y <= p.top + h + 6) n++;
      if (n < least) [best, least] = [p, n];
      if (!n) break;
    }
    return best;
  };
  const selAlertObj = selAlert ? myAlerts.find((a) => a.id === selAlert) ?? null : null;

  // The time left in the newest candle, while it's the current one.
  const lastRow = rows[rows.length - 1];
  const countdown = lastRow && lastRow.t >= bucket * step ? fmtLeft((bucket + 1) * step - nowSec) : null;

  // --- drawing ---
  const sceneWith = (over: Partial<Scene>): Scene => ({
    rows,
    bars,
    kind,
    unit,
    studies,
    overlays,
    params,
    marks,
    hover,
    plus: tool === "cursor" && !cmenu,
    drawings: shown,
    selected,
    draft,
    measure,
    alerts: alertLines,
    selAlert,
    countdown,
    hl: inds.has("hl"),
    firstT: complete && real.length ? real[0].t : null,
    fmt: (v) => fmtUnit(unit, v),
    fmtTick: (v, d) => fmtTick(unit, v, d),
    ...over,
  });
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const c = canvas.current;
      if (!c || !w) return;
      const ctx = c.getContext("2d");
      if (!ctx) return;
      const dpr = window.devicePixelRatio || 1;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(H * dpr)) {
        c.width = Math.round(w * dpr);
        c.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, H);
      if (!geo) return;
      drawChart(ctx, geo, sceneWith({}), readColors());
    });
    return () => cancelAnimationFrame(raf);
  });

  // --- view changes ---
  /** The view with time `right` at the right edge: following the newest
   * candle once its end is in view (the empty space after it kept, in
   * candles, as TradingView keeps its right offset), else held there.
   * Bounded by where the data starts and by FUTURE. */
  const viewAt = useCallback(
    (right: number, span: number, g: Geo): View => {
      const max = g.edge + span * FUTURE;
      const min = Math.min(Math.min(lowest, g.t0) + span * 0.2, max);
      const r = clamp(right, min, max);
      if (r >= g.edge - g.step * 0.5) return { span, right: null, pad: Math.max(0, (r - g.edge) / g.step) };
      return { span, right: r, pad: RIGHT_PAD };
    },
    [lowest],
  );
  /** The range picked last, if the view is that range again. */
  const presetOf = (v: View) => (v.right == null && Math.abs(v.pad - RIGHT_PAD) < 0.5 ? pickedAt(v.span) : null);
  const setRight = useCallback(
    (right: number, g: Geo) => {
      const v = viewAt(right, g.span, g);
      setView(v);
      setPreset(presetOf(v));
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [viewAt],
  );

  const zoomAt = useCallback(
    (x: number, f: number) => {
      const g = geoRef.current;
      if (!g) return;
      const span = clampSpan(g.span * f, g.plotW, g.step);
      if (span === g.span) return;
      setPreset(null);
      // Following the newest candle: the right edge stays put (and the
      // empty candles after it). Otherwise the time under the pointer does.
      if (g.live || x >= g.plotW) {
        setView((v) => ({ ...v, span }));
        return;
      }
      const tp = g.tOfX(x);
      setView(viewAt(tp + ((g.plotW - x) * span) / g.plotW, span, g));
    },
    [viewAt],
  );

  const choosePreset = (k: PresetKey) => applyPreset(k, true);

  const chooseInterval = (k: IntervalKey) => {
    const st = INTERVALS.find((x) => x.k === k)!.step;
    const plotW = Math.max(60, w - PAD_R);
    const span = clampSpan(view.span, plotW, st);
    setIvKey(k);
    setHover(null);
    setPrefs({ chartIv: k });
    if (span !== view.span) {
      setPreset(null);
      setView({ ...view, span });
    }
  };

  const reset = () => choosePreset(preset ?? picked.current?.k ?? "1D");
  const goLive = () => {
    setView((v) => ({ ...v, right: null, pad: RIGHT_PAD }));
    setPreset((p) => p ?? pickedAt(view.span));
  };
  const toggleInd = (k: IndKey) => {
    const on = new Set(prefs.chartInd);
    const off = on.has(k);
    if (off) on.delete(k);
    else on.add(k);
    if (off) setScale(k, null);
    setPrefs({
      chartInd: STUDIES.map((x) => x.k).filter((x) => on.has(x)),
      ...(off ? { chartHidden: prefs.chartHidden.filter((x) => x !== k) } : {}),
    });
  };
  const toggleHidden = (k: IndKey) => {
    const h = new Set(prefs.chartHidden);
    if (h.has(k)) h.delete(k);
    else h.add(k);
    setPrefs({ chartHidden: [...h] });
  };

  const pickTool = (t: Tool) => {
    maker.current.reset();
    setPending(null);
    setDraft(null);
    setMeasure(null);
    setTool(t);
    if (t !== "cursor") {
      setSelected(null);
      setSelAlert(null);
      if (hideDraw && t !== "measure") setPrefs({ chartHideDraw: false });
    }
  };

  const addDrawing = (d: Drawing) => {
    setDrawings((was) => [...was, d]);
    setSelected(d.id);
    setSelAlert(null);
  };
  const changeDrawing = (did: string, patch: Partial<Drawing>, merge?: string) =>
    setDrawings((was) => was.map((x) => (x.id === did ? ({ ...x, ...patch } as Drawing) : x)), merge);
  /** One of TradeCanvas's tools drawn to the end: kept, selected, its text asked for if it's a text. */
  const commitTc = () => {
    const d = maker.current.take(newId(), unit);
    setDraft(null);
    setTool("cursor");
    if (!d) return;
    addDrawing(d);
    if (textFirst(d.type)) setTextFor(d.id);
  };
  const deleteDrawing = (did: string) => {
    setDrawings((was) => was.filter((d) => d.id !== did));
    setSelected(null);
  };

  /** An alert at `price` on this coin, at once (the + by the axis, the menu, Alt+A). */
  const quickAlert = (price: number) => {
    if (nowPx == null) return;
    unlockAudio();
    const a = addAlert({ asset: sym, tk: ticker, unit, price }, nowPx);
    if (a) {
      setSelAlert(a.id);
      setSelected(null);
    }
  };

  // --- popovers under the bar (indicators, chart type, alerts) ---
  const openPop = (k: Pop["k"], el: HTMLElement | null) => {
    if (pop?.k === k) return setPop(null);
    popBtn.current = el;
    const box = anchor.current?.getBoundingClientRect();
    const left = el && box ? el.getBoundingClientRect().left - box.left : 14;
    setPop({ k, left: clamp(left, 8, Math.max(8, (box?.width ?? 400) - (k === "alerts" ? 330 : 270))) });
  };
  useEffect(() => {
    if (!pop) return;
    const on = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!anchor.current?.contains(t) && !popBtn.current?.contains(t)) setPop(null);
    };
    document.addEventListener("pointerdown", on);
    return () => document.removeEventListener("pointerdown", on);
  }, [pop]);
  const closeMenu = useCallback(() => setCmenu(null), []);
  const closeEditing = useCallback(() => setEditing(null), []);
  const closeDrawEdit = useCallback(() => setDrawEdit(null), []);
  const closeSearch = useCallback(() => {
    setSearch(null);
    area.current?.focus({ preventScroll: true });
  }, []);

  // --- pointer ---
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<Drag | null>(null);
  const moved = useRef(false);

  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const hoverAt = (x: number, y: number, g: Geo) => {
    if (x > g.plotW || y > g.axisY || y < 0) return setHover(null);
    const i = clamp(Math.round((g.tOfX(x) - g.step / 2 - g.t0) / g.step), 0, rows.length - 1);
    setHover({ i, x, y });
  };

  const inPrice = (y: number, g: Geo) => y >= g.price.top && y <= g.price.top + g.price.h;
  /** The pane at y (the gap above a pane counts as its own). */
  const paneAt = (y: number, g: Geo): Pane | null => g.panes.find((p) => y >= p.top - GAP && y <= p.top + p.h) ?? null;
  /** A pane's values per pixel, for its scale (lower panes keep 4 px clear at each end). */
  const paneH = (p: Pane) => (p.kind === "price" ? p.h : p.h - 8);
  /** A pane's scale stretched by f around its middle (a drag or a wheel on its axis). */
  const stretch = (p: Pane, lo0: number, hi0: number, f: number) => {
    const mid = (lo0 + hi0) / 2, half = ((hi0 - lo0) / 2) * f;
    if (!(half > 0) || !isFinite(half)) return;
    setScale(p.kind, { lo: mid - half, hi: mid + half });
  };
  /** Touch on the page scrolls it up and down (touch-action: pan-y); full screen, a drag moves the values too. */
  const freeY = (e: { pointerType: string }) => e.pointerType !== "touch" || full;

  /** What TradeCanvas's tools are drawn and clicked on now (the price pane). */
  const frameOf = (g: Geo): TcFrame => drawFrame(g, rows, (v) => fmtUnit(unit, v));
  const hitTest = (x: number, y: number, g: Geo): Drawing | null => {
    let f: TcFrame | null = null;
    for (let k = shown.length - 1; k >= 0; k--) {
      const d = shown[k];
      if (d.kind === "tc") {
        if (inPrice(y, g) && tcHit((f ??= frameOf(g)), d, x, y)) return d;
        continue;
      }
      if (d.kind === "vline" ? y < g.axisY && hitDrawing(g, d, x, y) : inPrice(y, g) && hitDrawing(g, d, x, y)) return d;
    }
    return null;
  };
  const alertAt = (y: number, g: Geo) => alertLines.find((a) => Math.abs(g.yOf(a.price) - y) <= 5) ?? null;
  const onPlus = (x: number, y: number, g: Geo) =>
    tool === "cursor" && hover != null && inPrice(hover.y, g) && x >= g.plotW - PLUS_OFF - 2 && x <= g.plotW - PLUS_OFF + 18 && Math.abs(y - hover.y) <= 10;

  const ptAt = (x: number, y: number, g: Geo): Pt => ({ t: g.tOfX(x), p: g.pOf(clamp(y, g.price.top, g.price.top + g.price.h)) });
  /** The magnet: a point snaps to the candle under it, at its nearest of
   * open, high, low and close (held Ctrl or ⌘ flips it). */
  const snapAt = (x: number, y: number, g: Geo, e: { ctrlKey: boolean; metaKey: boolean }): Pt => {
    const pt = ptAt(x, y, g);
    if (prefs.chartMagnet === (e.ctrlKey || e.metaKey) || !bars.length) return pt;
    const i = clamp(Math.round((g.tOfX(x) - g.step / 2 - g.t0) / g.step), 0, bars.length - 1);
    const k = bars[i];
    const vals = kind === "line" || kind === "area" ? [k.c] : [k.o, k.h, k.l, k.c];
    let best = vals[0];
    for (const v of vals) if (Math.abs(g.yOf(v) - y) < Math.abs(g.yOf(best) - y)) best = v;
    return { t: k.t + g.step / 2, p: best };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = geoRef.current;
    if (!g) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const { x, y } = local(e);
    pointers.current.set(e.pointerId, { x, y });
    moved.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      drag.current = { kind: "pinch", d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, span0: g.span, R0: g.R, mid0: (a.x + b.x) / 2, live: g.live };
      setDraft(null);
      setHover(null);
      return;
    }
    if (pointers.current.size > 2) return;
    if (x > g.plotW) {
      // A pane's axis: dragging it stretches that pane's scale.
      const p = y <= g.axisY ? paneAt(y, g) : null;
      if (p) drag.current = { kind: "yscale", pane: p.kind, y0: y, lo0: p.lo, hi0: p.hi };
      return;
    }
    if (y > g.axisY) {
      drag.current = { kind: "xscale", x0: x, span0: g.span, R0: g.R, live: g.live };
      return;
    }
    // The "+" by the price axis: an alert or a line at that price.
    if (onPlus(x, y, g)) {
      pointers.current.delete(e.pointerId);
      setCmenu({ x: g.plotW - PLUS_OFF, y: hover!.y + 10, t: g.tOfX(x), price: g.pOf(hover!.y), hit: null, alert: null });
      return;
    }
    const pt = snapAt(x, y, g, e);
    if ((tool === "hline" || tool === "vline") && (tool === "vline" || inPrice(y, g))) {
      addDrawing({ id: newId(), kind: tool, unit, a: pt });
      setDraft(null);
      setTool("cursor");
      return;
    }
    if (isTwo(tool) && inPrice(y, g)) {
      if (pending) {
        addDrawing({ id: newId(), kind: tool, unit, a: pending, b: pt });
        setPending(null);
        setDraft(null);
        setTool("cursor");
        return;
      }
      drag.current = { kind: "draw", tool, a: pt, x0: x, y0: y };
      setDraft({ id: "", kind: tool, unit, a: pt, b: pt });
      return;
    }
    if (isTcTool(tool) && inPrice(y, g)) {
      const type = tcType(tool);
      const f = frameOf(g);
      const p = tcPoint(f, type, x, y, () => (freehand(type) ? ptAt(x, y, g) : pt));
      const step = maker.current.press(type, p, { x, y }, (q) => tcPixel(f, type, q));
      if (step === "done") return commitTc();
      if (step === "cancel") {
        maker.current.reset();
        setDraft(null);
        return;
      }
      drag.current = { kind: "tcdraw", x0: x, y0: y, first: maker.current.count === 1 };
      setDraft(maker.current.preview(unit));
      return;
    }
    if ((tool === "measure" || e.shiftKey) && inPrice(y, g)) {
      drag.current = { kind: "measure", a: pt, x0: x, y0: y };
      setMeasure({ a: pt, b: pt });
      return;
    }
    setMeasure(null);
    // A handle of the selected drawing moves that end alone.
    if (selDrawing && isTwoPoint(selDrawing) && !selDrawing.locked) {
      const h = handleAt(g, selDrawing, x, y);
      if (h) {
        drag.current = { kind: "point", orig: selDrawing, which: h, x0: x, y0: y };
        return;
      }
    }
    if (selDrawing?.kind === "tc" && !selDrawing.locked) {
      const h = tcHandleAt(frameOf(g), selDrawing, x, y);
      if (h >= 0) {
        drag.current = { kind: "tcpoint", orig: selDrawing, i: h, x0: x, y0: y };
        return;
      }
    }
    const hit = hitTest(x, y, g);
    if (hit) {
      setSelected(hit.id);
      setSelAlert(null);
      if (!hit.locked) {
        drag.current = { kind: "move", orig: hit, x0: x, y0: y };
        return;
      }
    } else {
      const al = inPrice(y, g) ? alertAt(y, g) : null;
      if (al) {
        setSelAlert(al.id);
        setSelected(null);
        drag.current = { kind: "alert", id: al.id, x0: x, y0: y };
        return;
      }
      setSelected(null);
      setSelAlert(null);
    }
    const p = paneAt(y, g) ?? g.price;
    drag.current = { kind: "pan", x0: x, y0: y, R0: g.R, span: g.span, pane: p.kind, lo0: p.lo, hi0: p.hi, vy0: null, free: freeY(e), touch: e.pointerType === "touch" };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = geoRef.current;
    if (!g) return;
    const { x, y } = local(e);
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, { x, y });
    const d = drag.current;
    const cv = canvas.current!;
    if (!d) {
      const handle =
        selDrawing && !selDrawing.locked && (selDrawing.kind === "tc" ? tcHandleAt(frameOf(g), selDrawing, x, y) >= 0 : isTwoPoint(selDrawing) && handleAt(g, selDrawing, x, y));
      cv.style.cursor =
        x > g.plotW ? (y <= g.axisY && paneAt(y, g) ? "ns-resize" : "default")
        : y > g.axisY ? "ew-resize"
        : tool !== "cursor" ? "crosshair"
        : onPlus(x, y, g) ? "pointer"
        : handle ? "move"
        : hitTest(x, y, g) ? "pointer"
        : inPrice(y, g) && alertAt(y, g) ? "ns-resize"
        : "crosshair";
      if (e.pointerType !== "touch") hoverAt(x, y, g);
      if (isTwo(tool) && pending) setDraft({ id: "", kind: tool, unit, a: pending, b: snapAt(x, y, g, e) });
      else if (tool === "hline" || tool === "vline") setDraft(x <= g.plotW && y < g.axisY ? { id: "", kind: tool, unit, a: snapAt(x, y, g, e) } : null);
      else if (isTcTool(tool) && maker.current.active) {
        // Where the next point would go.
        const type = tcType(tool);
        if (maker.current.move(tcPoint(frameOf(g), type, x, y, () => snapAt(x, y, g, e)), { x, y })) setDraft(maker.current.preview(unit));
      }
      return;
    }
    if (d.kind === "pinch") {
      const pts = [...pointers.current.values()];
      if (pts.length < 2) return;
      const [a, b] = pts;
      const span = clampSpan((d.span0 * d.d0) / (Math.hypot(a.x - b.x, a.y - b.y) || 1), g.plotW, g.step);
      const mid = (a.x + b.x) / 2;
      setPreset(null);
      if (d.live) {
        setView((v) => ({ ...v, span, right: null }));
        return;
      }
      const tp = d.R0 - ((g.plotW - d.mid0) * d.span0) / g.plotW;
      setView(viewAt(tp + ((g.plotW - mid) * span) / g.plotW, span, g));
      return;
    }
    const dx = "x0" in d ? x - d.x0 : 0, dy = "y0" in d ? y - d.y0 : 0;
    if (Math.hypot(dx, dy) > 4) moved.current = true;
    switch (d.kind) {
      case "pan": {
        if (!moved.current) return;
        cv.style.cursor = "grabbing";
        setRight(d.R0 - (dx * d.span) / g.plotW, g);
        // Up or down moves the pane's values too, as on TradingView, and
        // that turns its auto-scale off (Auto, or a double-click on its axis,
        // turns it back on). A pane already set moves at once; one on auto
        // waits for a clear move up or down, so a sideways pan with a wobble
        // keeps fitting the candles. Either way the values then follow the
        // pointer from where the drag began, on the scale it began with.
        const p = g.panes.find((q) => q.kind === d.pane);
        if (p && d.free) {
          if (d.vy0 == null && (p.manual || (Math.abs(dy) >= V_ENGAGE && Math.abs(dy) >= Math.abs(dx) * 0.25))) d.vy0 = d.y0;
          if (d.vy0 != null) {
            const dv = ((y - d.vy0) / paneH(p)) * (d.hi0 - d.lo0);
            setScale(p.kind, { lo: d.lo0 + dv, hi: d.hi0 + dv });
          }
        }
        if (d.touch) setHover(null);
        else hoverAt(x, y, g);
        return;
      }
      case "yscale": {
        const p = g.panes.find((q) => q.kind === d.pane);
        if (p) stretch(p, d.lo0, d.hi0, Math.exp((y - d.y0) * 0.006));
        return;
      }
      case "xscale": {
        const span = clampSpan(d.span0 * Math.exp(-dx * 0.006), g.plotW, g.step);
        setPreset(null);
        setView((v) => ({ ...v, span, right: d.live ? null : d.R0 }));
        return;
      }
      case "draw":
        setDraft({ id: "", kind: d.tool, unit, a: d.a, b: snapAt(x, y, g, e) });
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        return;
      case "tcdraw": {
        // A stroke takes a point; otherwise the next point follows the pointer.
        if (!isTcTool(tool)) return;
        const type = tcType(tool);
        const p = tcPoint(frameOf(g), type, x, y, () => (freehand(type) ? ptAt(x, y, g) : snapAt(x, y, g, e)));
        if (maker.current.move(p, { x, y })) setDraft(maker.current.preview(unit));
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        return;
      }
      case "tcpoint": {
        if (!moved.current) return;
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        const f = frameOf(g);
        setMoving(tcMoveHandle(f, d.orig, d.i, tcPoint(f, d.orig.type, x, y, () => snapAt(x, y, g, e))));
        return;
      }
      case "measure":
        setMeasure({ a: d.a, b: snapAt(x, y, g, e) });
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        return;
      case "point":
        if (!moved.current) return;
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        setMoving({ ...d.orig, [d.which]: snapAt(x, y, g, e) });
        return;
      case "move": {
        if (!moved.current) return;
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        const dt = (dx * g.span) / g.plotW;
        const mv = (p: Pt): Pt => ({ t: p.t + dt, p: g.pOf(g.yOf(p.p) + dy) });
        const o = d.orig;
        setMoving(o.kind === "tc" ? tcShift(frameOf(g), o, dx, dy, mv) : isTwoPoint(o) ? { ...o, a: mv(o.a), b: mv(o.b) } : { ...o, a: mv(o.a) });
        return;
      }
      case "alert":
        if (!moved.current) return;
        if (e.pointerType !== "touch") hoverAt(x, y, g);
        setMovingAlert({ id: d.id, price: g.pOf(clamp(y, g.price.top, g.price.top + g.price.h)) });
        return;
    }
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = geoRef.current;
    pointers.current.delete(e.pointerId);
    const d = drag.current;
    if (!d || !g) {
      drag.current = null;
      return;
    }
    if (d.kind === "pinch") {
      // One finger left: it pans from here.
      const rest = [...pointers.current.values()][0];
      const p = rest ? paneAt(rest.y, g) ?? g.price : g.price;
      drag.current = rest
        ? { kind: "pan", x0: rest.x, y0: rest.y, R0: g.R, span: g.span, pane: p.kind, lo0: p.lo, hi0: p.hi, vy0: null, free: freeY(e), touch: true }
        : null;
      moved.current = true;
      return;
    }
    drag.current = null;
    const { x, y } = local(e);
    switch (d.kind) {
      case "draw":
        if (moved.current) {
          addDrawing({ id: newId(), kind: d.tool, unit, a: d.a, b: snapAt(x, y, g, e) });
          setDraft(null);
          setTool("cursor");
        } else setPending(d.a); // click, then click the other end
        return;
      case "tcdraw": {
        // A stroke ends with the press.
        const r = maker.current.release();
        if (r === "done") return commitTc();
        if (r === "cancel") {
          maker.current.reset();
          setDraft(null);
          return;
        }
        // Dragged from the first point: where the drag ends is the second, as our own lines are drawn.
        if (d.first && moved.current && maker.current.active && isTcTool(tool)) {
          const type = tcType(tool);
          const f = frameOf(g);
          const step = maker.current.press(type, tcPoint(f, type, x, y, () => snapAt(x, y, g, e)), { x, y }, (q) => tcPixel(f, type, q));
          if (step === "done") return commitTc();
          setDraft(maker.current.preview(unit));
        }
        return;
      }
      case "measure":
        if (!moved.current) setMeasure(null);
        if (tool === "measure") setTool("cursor");
        return;
      case "move":
      case "point":
      case "tcpoint": {
        const m = movingNow.current;
        if (m) setDrawings((was) => was.map((x) => (x.id === m.id ? m : x)));
        setMoving(null);
        return;
      }
      case "alert":
        if (moved.current && nowPx != null) moveAlert(d.id, g.pOf(clamp(y, g.price.top, g.price.top + g.price.h)), nowPx);
        setMovingAlert(null);
        return;
      case "pan":
        canvas.current!.style.cursor = "crosshair";
        // A tap shows the values there (touch has no hover).
        if (!moved.current && d.touch) hoverAt(x, y, g);
        return;
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const g = geoRef.current;
    if (!g) return;
    const { x, y } = local(e);
    // A pane's axis: back to auto. The time axis: back to the range.
    const p = y <= g.axisY ? paneAt(y, g) : null;
    if (x > g.plotW && p) setScale(p.kind, null);
    else if (y > g.axisY) reset();
  };

  const cancelTool = () => {
    maker.current.reset();
    setPending(null);
    setDraft(null);
    setMeasure(null);
    setTool("cursor");
  };

  const onContextMenu = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const g = geoRef.current;
    if (!g) return;
    // While drawing, a right-click cancels (as on TradingView).
    if (tool !== "cursor" || pending) return cancelTool();
    const { x, y } = local(e);
    if (x > g.plotW || y > g.axisY) return;
    const price = inPrice(y, g) ? g.pOf(y) : null;
    const hit = hitTest(x, y, g);
    const al = !hit && price != null ? alertAt(y, g) : null;
    if (hit) {
      setSelected(hit.id);
      setSelAlert(null);
    } else if (al) {
      setSelAlert(al.id);
      setSelected(null);
    }
    setCmenu({ x, y, t: g.tOfX(x), price, hit: hit?.id ?? null, alert: al?.id ?? null });
  };

  // The wheel zooms (and a sideways swipe pans); over a pane's axis it
  // stretches that pane's scale. A native listener, since React's is
  // passive and can't keep the page from scrolling.
  const wheel = useRef({ zoomAt, setRight, paneAt, stretch });
  wheel.current = { zoomAt, setRight, paneAt, stretch };
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const on = (e: WheelEvent) => {
      const g = geoRef.current;
      if (!g) return;
      e.preventDefault();
      const unitPx = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * unitPx, dy = e.deltaY * unitPx;
      const r0 = c.getBoundingClientRect();
      const ax = e.clientX - r0.left, ay = e.clientY - r0.top;
      const p = ax > g.plotW && ay <= g.axisY ? wheel.current.paneAt(ay, g) : null;
      if (p) {
        wheel.current.stretch(p, p.lo, p.hi, Math.exp(clamp(dy, -200, 200) * 0.0015));
        return;
      }
      if (Math.abs(dx) > Math.abs(dy)) {
        wheel.current.setRight(g.R + (dx * g.span) / g.plotW, g);
        return;
      }
      const r = c.getBoundingClientRect();
      wheel.current.zoomAt(e.clientX - r.left, Math.exp(clamp(dy, -200, 200) * 0.0015));
    };
    c.addEventListener("wheel", on, { passive: false });
    return () => c.removeEventListener("wheel", on);
  }, []);

  // --- keys (the chart takes focus when clicked, or by Tab) ---
  const onKeyDown = (e: React.KeyboardEvent<HTMLElement> | KeyboardEvent) => {
    // Typing in a field, or moving through a menu, isn't for the chart; Esc
    // still closes what's open.
    if (e.key !== "Escape" && (e.target as HTMLElement | null)?.closest?.("input, textarea, select, [role=menu], [role=dialog]")) return;
    const g = geoRef.current;
    const mod = e.ctrlKey || e.metaKey;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (mod && !e.altKey && e.code === "KeyZ") {
      stop();
      // While drawing: the last point placed goes (the drawing, with its first).
      if (maker.current.active && !e.shiftKey) {
        if (!maker.current.undoPoint()) maker.current.reset();
        setDraft(maker.current.preview(unit));
        return;
      }
      if (e.shiftKey) dr.redo();
      else dr.undo();
      setSelected(null);
      return;
    }
    if (mod && !e.altKey && e.code === "KeyY") {
      stop();
      dr.redo();
      return;
    }
    if (e.altKey && !mod) {
      const t = ({ KeyH: "hline", KeyV: "vline", KeyT: "trend", KeyF: "fib" } as Record<string, Tool>)[e.code];
      if (t) {
        stop();
        pickTool(tool === t ? "cursor" : t);
        return;
      }
      if (e.code === "KeyA") {
        stop();
        if (hover && g && inPrice(hover.y, g)) quickAlert(g.pOf(hover.y));
        else openPop("alerts", alertsBtn.current);
        return;
      }
    }
    // Typing a ticker opens the search (as on TradingView).
    if (!mod && !e.altKey && e.key.length === 1 && /[a-z]/i.test(e.key)) {
      stop();
      setSearch(e.key);
      return;
    }
    if (!g) return;
    let done = true;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowRight": {
        const dir = e.key === "ArrowLeft" ? -1 : 1;
        if (e.shiftKey) {
          setRight(g.R + dir * g.span * 0.1, g);
          break;
        }
        // Step the crosshair a candle, the view following it.
        const i = clamp((hover?.i ?? rows.length - 1) + dir, 0, rows.length - 1);
        const x = g.xOfT(rows[i].t);
        if (x < g.spacing || x > g.plotW - g.spacing) setRight(g.R + dir * g.step * Math.max(1, Math.round(g.span / g.step / 10)), g);
        setHover({ i, x, y: g.yOf(rows[i].c) });
        break;
      }
      case "+":
      case "=":
        zoomAt(g.plotW, 0.8);
        break;
      case "-":
      case "_":
        zoomAt(g.plotW, 1.25);
        break;
      case "Home":
      case "0":
        reset();
        break;
      case "End":
        goLive();
        break;
      case "Escape":
        if (pending || draft || measure || tool !== "cursor" || selected || selAlert || pop || editing) {
          cancelTool();
          setSelected(null);
          setSelAlert(null);
          setPop(null);
          setEditing(null);
        } else if (full) exitFull();
        else done = false;
        break;
      case "Enter":
        // A path ends.
        if (maker.current.active && maker.current.finish() === "done") commitTc();
        else done = false;
        break;
      case "Delete":
      case "Backspace":
        if (selected) deleteDrawing(selected);
        else if (selAlert) {
          removeAlert(selAlert);
          setSelAlert(null);
        } else done = false;
        break;
      default:
        done = false;
    }
    if (done) stop();
  };

  // Keys pressed with nothing focused (the page, or a button that went away
  // once clicked) are the chart's too, as on TradingView: undo, the Alt
  // tools, Delete, Escape, a ticker. Not the keys that scroll the page, and
  // only while the chart is on screen.
  const keysNow = useRef(onKeyDown);
  useEffect(() => {
    keysNow.current = onKeyDown;
  });
  useEffect(() => {
    const PAGE = new Set(["Home", "End", "PageUp", "PageDown", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " ", "+", "-", "=", "_", "0"]);
    const k = (e: KeyboardEvent) => {
      const a = document.activeElement;
      if (e.defaultPrevented || (a && a !== document.body) || PAGE.has(e.key)) return;
      if (document.querySelector("[aria-modal=true]")) return;
      const r = area.current?.getBoundingClientRect();
      if (!r || r.bottom < 40 || r.top > window.innerHeight - 40) return;
      keysNow.current(e);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, []);

  // --- full screen: the browser's own where it has one (not on iPhones),
  // else the card fills the window ---
  // The document's, not the card's: the bookmarks panel shows over it, and
  // a move to another market's page (whose chart opens full) doesn't end it.
  const exitFull = () => {
    dropCarry();
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    setFull(false);
  };
  const toggleFull = () => {
    if (full) return exitFull();
    const el = document.documentElement;
    setFull(true);
    if (el.requestFullscreen && !document.fullscreenElement) el.requestFullscreen().catch(() => {});
  };
  // Leaving the page from full screen (Back) ends it, unless for another chart.
  useEffect(
    () => () => {
      if (fullNow.current && !fullCarried() && document.fullscreenElement) document.exitFullscreen().catch(() => {});
    },
    [],
  );
  useEffect(() => {
    const on = () => {
      if (!document.fullscreenElement) setFull(false);
    };
    document.addEventListener("fullscreenchange", on);
    return () => document.removeEventListener("fullscreenchange", on);
  }, []);
  useEffect(() => {
    if (!full) return;
    document.body.style.overflow = "hidden";
    document.documentElement.dataset.chartFull = "1";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.fullscreenElement) setFull(false);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = "";
      delete document.documentElement.dataset.chartFull;
      window.removeEventListener("keydown", onKey);
    };
  }, [full]);

  // --- a PNG of the chart, with a title band ---
  const screenshot = () => {
    if (!geo || !rows.length) return;
    const dpr = Math.max(2, window.devicePixelRatio || 1);
    const band = 46;
    const cv = document.createElement("canvas");
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(H * dpr);
    const cctx = cv.getContext("2d");
    if (!cctx) return;
    cctx.scale(dpr, dpr);
    drawChart(cctx, geo, sceneWith({ hover: null, selected: null, selAlert: null, draft: null, plus: false, countdown: null }), readColors());
    const out = document.createElement("canvas");
    out.width = cv.width;
    out.height = cv.height + Math.round(band * dpr);
    const ctx = out.getContext("2d");
    if (!ctx) return;
    const col = readColors();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = col.surface;
    ctx.fillRect(0, 0, w, H + band);
    const last = rows[rows.length - 1];
    ctx.fillStyle = col.ink;
    ctx.font = "700 15px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    const typeName = kind === "ha" ? " · Heikin Ashi" : "";
    ctx.fillText(`${ticker} · ${iv.k} · ${unitOf(unit).label}${typeName}`, 14, 21);
    ctx.font = "12px system-ui, -apple-system, 'Segoe UI', sans-serif";
    ctx.fillStyle = col.ink2;
    const chg = visible ? `  ${fmtPct(visible.change, 2)} ${visible.label}` : "";
    ctx.fillText(`${fmtUnit(unit, last.c)}${chg}  ·  ${fullTime(Date.now() / 1000, 60)}`, 14, 38);
    ctx.textAlign = "right";
    ctx.fillText(window.location.host || "AlgoAlgo", w - 14, 21);
    if (hl) ctx.fillText("Data: Hyperliquid", w - 14, 38);
    ctx.drawImage(cv, 0, band, w, H);
    drawLegend(ctx, geo, band, col);
    out.toBlob((b) => {
      if (!b) return;
      const a = document.createElement("a");
      const d = new Date();
      const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}`;
      a.href = URL.createObjectURL(b);
      a.download = `${ticker.replace(/[^\w.-]+/g, "_")}-${iv.k}-${stamp}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }, "image/png");
  };

  /** The page's legend and pane labels, written into the PNG (the page draws
   * them in HTML): the lines' names, so color never stands alone. */
  const drawLegend = (ctx: CanvasRenderingContext2D, g: Geo, dy: number, col: ReturnType<typeof readColors>) => {
    const i = g.i1; // the last candle in view
    const k = rows[i];
    const v = (s?: Series) => (s ? s[i] ?? null : null);
    type Run = { text: string; ink?: string; key?: string; dash?: number[] };
    const write = (x: number, y: number, runs: Run[]) => {
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      for (const r of runs) {
        if (r.key) {
          ctx.strokeStyle = r.key;
          ctx.lineWidth = 2;
          ctx.setLineDash(r.dash ?? []);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x + 14, y);
          ctx.stroke();
          ctx.setLineDash([]);
          x += 19;
        }
        ctx.fillStyle = r.ink ?? col.ink;
        ctx.fillText(r.text, x, y);
        x += ctx.measureText(r.text).width + 8;
      }
    };
    ctx.font = "11.5px system-ui, -apple-system, 'Segoe UI', sans-serif";
    const prev = i > 0 ? rows[i - 1].c : k.o;
    let y = dy + g.price.top + 12;
    const f = (x: number | null) => fmtUnit(unit, x);
    write(8, y, [
      { text: "O", ink: col.ink3 }, { text: f(k.o) }, { text: "H", ink: col.ink3 }, { text: f(k.h) },
      { text: "L", ink: col.ink3 }, { text: f(k.l) }, { text: "C", ink: col.ink3 }, { text: f(k.c) },
      { text: `${k.c > prev ? "▲" : k.c < prev ? "▼" : ""} ${fmtPct(prev ? k.c / prev - 1 : 0, 2)}` },
    ]);
    const col0 = (p: Plot) => col[plotCol(p, i)];
    const dashOf = (p: Plot) => (p.style === "dots" ? [1.5, 3] : p.dash);
    for (const d of ON_PRICE) {
      const o = studies[d.k];
      if (!o || hidden.has(d.k)) continue;
      const vals = o.plots.map((p) => f(v(p.s))).join(" · ");
      const p0 = o.plots[0]; // none for a volume profile
      write(8, (y += 16), [{ text: d.name(params), ink: col.ink3, key: p0 && col0(p0), dash: p0 && dashOf(p0) }, { text: o.note ? `${vals}  ·  ${o.note}` : vals }]);
    }
    for (const p of g.panes) {
      const py = dy + p.top + 9;
      if (p.kind === "price") continue;
      if (p.kind === "vol") {
        write(8, py, [{ text: "Volume", ink: col.ink2 }, { text: k.v ? fmtVol(unit, k.v) : "—" }]);
        continue;
      }
      const d = STUDY[p.kind], o = studies[p.kind];
      if (!o) continue;
      const many = o.plots.length > 1;
      const runs: Run[] = [{ text: d.name(params), ink: col.ink2, key: many ? undefined : col0(o.plots[0]), dash: many ? undefined : dashOf(o.plots[0]) }];
      for (const pl of o.plots) {
        if (many) runs.push({ text: pl.name, ink: col.ink2, key: pl.style === "hist" ? undefined : col0(pl), dash: dashOf(pl) });
        runs.push({ text: paneVal(d, v(pl.s)) });
      }
      write(8, py, runs);
    }
  };

  // --- the change over what's in view ---
  const visible = useMemo(() => {
    if (!geo || !rows.length) return null;
    const first = clamp(Math.ceil((geo.R - geo.span - geo.t0) / step), 0, rows.length - 1);
    const lastI = geo.i1;
    const a = rows[first], b = rows[lastI];
    if (!a || !b || !a.o) return null;
    const change = b.c / a.o - 1;
    const whole = first > 0 || (complete && a.t <= geo.R - geo.span + step);
    const p = PRESETS.find((x) => x.k === preset);
    const withDay = geo.span > 20 * 3600 || new Date(a.t * 1000).getDate() !== new Date().getDate();
    const label = p && geo.live && (whole || preset === "All")
      ? p.over
      : geo.live
        ? `since ${shortTime(a.t, withDay)}`
        : `${shortTime(a.t, withDay)} → ${shortTime(b.t + step, withDay && !sameDay(a.t, b.t + step))}`;
    return { change, label };
  }, [geo, rows, step, preset, complete]);

  // --- the legend: the candle under the crosshair, else the newest ---
  const li = hover && rows[hover.i] ? hover.i : geo ? geo.i1 : rows.length - 1; // else the last candle in view
  const lc: Candle | undefined = rows[li];
  const prevC = li > 0 ? rows[li - 1].c : lc?.o;
  const at = (s?: Series) => (s ? s[li] ?? null : null);
  const mk = marks && lc ? marks.get(lc.t) : undefined;
  const paneTop = (k: PaneKind) => geo?.panes.find((p) => p.kind === k)?.top;
  const moved_ = geo != null && (!geo.live || preset == null || Object.keys(scales).length > 0);
  /** A lower pane's value, as its indicator reads. */
  const paneVal = (d: StudyDef, v: number | null) => (v == null ? "—" : fmtVal(d.fmt, v, { unit, fmt: (x) => fmtUnit(unit, x) }));
  const busyMsg = load.state === "loading" && !rows.length;
  const TypeIcon = (CHART_TYPES.find((t) => t.k === kind) ?? CHART_TYPES[0]).Icon;

  const intervalTitle = (k: IntervalKey) =>
    k === "15m" ? "15-minute candles (summed from 5m)" : k === "4h" ? "4-hour candles (summed from 1h)" : `${k} candles`;

  const hint =
    isTcTool(tool) ? tcHint(tcType(tool), maker.current.count)
    : pending && isTwo(tool) ? `Click where the ${KIND_NAMES[tool]} ends (Esc cancels)`
    : tool === "hline" ? "Click a price to draw a line there (Esc cancels)"
    : tool === "vline" ? "Click a time to draw a line there (Esc cancels)"
    : isTwo(tool) ? `${cap(KIND_NAMES[tool])}: drag from one end to the other, or click both ends`
    : tool === "measure" && !measure ? "Drag from one point to another to measure"
    : null;

  // The right-click (or "+") menu.
  const menuItems = (m: CMenu): MenuItem[] => {
    const items: MenuItem[] = [];
    const hit = m.hit ? shown.find((d) => d.id === m.hit) : null;
    const f = (v: number) => fmtUnit(unit, v);
    if (hit) {
      items.push({ label: `Delete this ${drawingName(hit)}`, kbd: "Del", act: () => deleteDrawing(hit.id), danger: true });
      items.push({ label: hit.locked ? "Unlock it" : "Lock it in place", act: () => changeDrawing(hit.id, { locked: !hit.locked }) });
      items.push("sep");
    }
    const al = m.alert ? myAlerts.find((a) => a.id === m.alert) : null;
    if (al) {
      items.push({ label: `Remove the alert at ${f(al.price)}`, kbd: "Del", act: () => removeAlert(al.id), danger: true });
      items.push("sep");
    }
    if (m.price != null) {
      const p = m.price;
      if (nowPx != null) items.push({ label: <>🔔 Add an alert at {f(p)}</>, kbd: "Alt+A", act: () => quickAlert(p) });
      items.push({ label: `Draw a price line at ${f(p)}`, act: () => addDrawing({ id: newId(), kind: "hline", unit, a: { t: m.t, p } }) });
      items.push({ label: `Copy the price ${f(p)}`, act: () => navigator.clipboard?.writeText(plainPrice(p)).catch(() => {}) });
      items.push("sep");
    }
    items.push({ label: "Reset the chart view", kbd: "Home", act: reset });
    if (!geo?.live) items.push({ label: "Go to the newest candle", kbd: "End", act: goLive });
    if (drawings.some((d) => d.unit === unit) || hideDraw) {
      items.push({ label: hideDraw ? "Show my drawings" : "Hide my drawings", act: () => setPrefs({ chartHideDraw: !hideDraw }) });
    }
    if (shown.length) {
      items.push({ label: `Remove all ${shown.length} drawing${shown.length > 1 ? "s" : ""}`, kbd: "Ctrl+Z undoes", act: () => setDrawings((was) => was.filter((d) => d.unit !== unit)), danger: true });
    }
    return items;
  };

  return (
    <section ref={card} className={`card chart-card${full ? " max" : ""}`} onKeyDown={onKeyDown}>
      <div className="card-title chart-title">
        <span>
          {full ? `${ticker} · ` : ""}Price{" "}
          {visible && (
            <span className={`chart-chg ${visible.change >= 0 ? "up-glyph" : "down-glyph"}`}>
              {visible.change > 0 ? "▲" : visible.change < 0 ? "▼" : ""} <span className="ink">{fmtPct(visible.change, 2)}</span>
            </span>
          )}{" "}
          <span className="muted">{visible?.label ?? ""}</span>
        </span>
        <div className="pond-ctl">
          <div className="seg" role="group" aria-label="Range">
            {PRESETS.map((x) => (
              <button key={x.k} aria-pressed={preset === x.k} onClick={() => choosePreset(x.k)}>
                {x.k}
              </button>
            ))}
          </div>
          {!hl && (
            <div className="seg" role="group" aria-label="Priced in">
              {/* Each coin but itself: goETH in BTC is the ETH/BTC pair. */}
              {UNITS.filter((u) => u.id !== asa).map((u) => (
                <button
                  key={u.k}
                  aria-pressed={unit === u.k}
                  onClick={() => onUnit(u.k)}
                  title={u.k === "usd" ? "Priced in US dollars" : `${ticker}/${u.label}: priced in ${u.label}`}
                >
                  {u.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="chart-bar">
        <button className="chip sym-chip" onClick={() => setSearch("")} title="Find another coin (or just type its ticker on the chart)">
          <SearchIcon /> {ticker}
          {unit !== "usd" && <span className="faint">/{unitOf(unit).label}</span>}
        </button>
        <BookmarkButton mark={bookmark} label={unit !== "usd" && !hl ? `${ticker}/${unitOf(unit).label}` : ticker} compact />
        <div className="seg" role="group" aria-label="Candle size">
          {INTERVALS.map((x) => (
            <button key={x.k} aria-pressed={ivKey === x.k} onClick={() => chooseInterval(x.k)} title={intervalTitle(x.k)}>
              {x.k}
            </button>
          ))}
        </div>
        <button className="chip icon-chip" aria-haspopup="menu" aria-expanded={pop?.k === "type"} onClick={(e) => openPop("type", e.currentTarget)} title="Chart type">
          <TypeIcon /> <CaretIcon />
        </button>
        <button className="chip" aria-pressed={log} onClick={() => setPrefs({ chartLog: !log })} title="Log scale: equal moves in % look the same size">
          Log
        </button>
        <button className="chip" aria-expanded={pop?.k === "ind"} aria-haspopup="true" onClick={(e) => openPop("ind", e.currentTarget)}>
          ƒx Indicators{inds.size ? ` · ${inds.size}` : ""}
        </button>
        <button ref={alertsBtn} className="chip" aria-expanded={pop?.k === "alerts"} aria-haspopup="dialog" onClick={(e) => openPop("alerts", e.currentTarget)} title="Price alerts (Alt+A)">
          <BellIcon /> Alerts{myAlerts.length ? ` · ${myAlerts.length}` : ""}
        </button>
        <span className="spacer" />
        {moved_ && (
          <button className="chip" onClick={reset} title="Back to the range and the newest candle (Home)">
            ⟲ Reset
          </button>
        )}
        <PanelToggle />
        <button className="chip icon-chip" onClick={screenshot} title="Save the chart as a PNG" aria-label="Save the chart as a PNG">
          <CameraIcon />
        </button>
        <button className="chip icon-chip full-btn" onClick={toggleFull} aria-pressed={full} title={full ? "Back to the page (Esc)" : "Full screen"} aria-label={full ? "Leave full screen" : "Full screen"}>
          {full ? "✕" : <FullIcon />}
        </button>
      </div>

      {/* Below the bar, not in it: the bar scrolls sideways on phones and would clip them. */}
      <div className="ind-anchor" ref={anchor}>
        {pop?.k === "ind" && (
          <IndMenu left={pop.left} params={params} on={inds} studies={studies} toggle={toggleInd} gear={(k) => (setEditing(k), setPop(null))} />
        )}
        {pop?.k === "type" && (
          <div className="ind-menu type-menu" role="menu" style={{ left: pop.left }}>
            {CHART_TYPES.map(({ k, label, Icon }) => (
              <button
                key={k}
                className="ind-row"
                role="menuitemradio"
                aria-checked={kind === k}
                onClick={() => {
                  setPrefs({ chartKind: k });
                  setPop(null);
                }}
              >
                <Icon /> <span>{label}</span>
              </button>
            ))}
          </div>
        )}
        {pop?.k === "alerts" && <AlertsPanel asset={sym} tk={ticker} unit={unit} now={nowPx} left={pop.left} />}
      </div>

      <div className="plot">
        <DrawTools
          tool={tool}
          pick={pickTool}
          picks={prefs.chartDrawPick}
          setPick={(g, k) => setPrefs({ chartDrawPick: { ...getPrefs().chartDrawPick, [g]: k } })}
          magnet={prefs.chartMagnet}
          toggleMagnet={() => setPrefs({ chartMagnet: !prefs.chartMagnet })}
          hidden={hideDraw}
          toggleHidden={() => {
            setPrefs({ chartHideDraw: !hideDraw });
            setSelected(null);
          }}
          count={shown.length}
          removeAll={() => {
            setDrawings((was) => was.filter((d) => d.unit !== unit));
            setSelected(null);
          }}
          undo={() => {
            dr.undo();
            setSelected(null);
          }}
          redo={() => dr.redo()}
          canUndo={dr.canUndo}
          canRedo={dr.canRedo}
          height={full ? undefined : H}
        />
        <div
          ref={area}
          className={`plot-area${tool !== "cursor" ? " drawing" : ""}`}
          style={full ? undefined : { height: H }}
          tabIndex={0}
          aria-label={`${ticker} price chart, ${iv.k} candles${lc ? `, last ${fmtUnit(unit, rows[rows.length - 1].c)}` : ""}. Arrow keys step through the candles, plus and minus zoom, type a ticker to switch coins.`}
          role="application"
        >
          <canvas
            ref={canvas}
            style={{ width: "100%", height: "100%", display: "block" }}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
            onPointerLeave={(e) => {
              if (drag.current || e.pointerType === "touch") return;
              setHover(null);
              if (tool === "hline" || tool === "vline") setDraft(null);
            }}
            onDoubleClick={onDoubleClick}
            onContextMenu={onContextMenu}
          />
          {geo && lc && (
            <div className="plot-legend" style={{ top: geo.price.top + 4 }}>
              <div className="lg-row">
                <span><span className="k">O</span> <span className="num">{fmtUnit(unit, lc.o)}</span></span>
                <span><span className="k">H</span> <span className="num">{fmtUnit(unit, lc.h)}</span></span>
                <span><span className="k">L</span> <span className="num">{fmtUnit(unit, lc.l)}</span></span>
                <span><span className="k">C</span> <span className="num">{fmtUnit(unit, lc.c)}</span></span>
                {prevC ? (
                  <span className="num">
                    <span className={lc.c >= prevC ? "up-glyph" : "down-glyph"}>{lc.c > prevC ? "▲" : lc.c < prevC ? "▼" : ""}</span> {fmtPct(lc.c / prevC - 1, 2)}
                  </span>
                ) : null}
              </div>
              <div className="lg-row faint">
                <span>{fullTime(lc.t, step)}</span>
                <span>{lc.n ? `${lc.n.toLocaleString("en-US")} ${hl ? "trade" : "swap"}${lc.n > 1 ? "s" : ""} · ${fmtVol(unit, lc.v)}` : hl ? "no trades" : "no swaps"}</span>
              </div>
              <div className="lg-inds">
                {ON_PRICE.map((d) => {
                  const o = studies[d.k];
                  if (!o) return null;
                  const vals = o.plots.map((p) => fmtUnit(unit, at(p.s))).join(" · ");
                  return (
                    <LgLine
                      key={d.k}
                      keyEl={o.plots[0] ? <Key d={d} p={o.plots[0]} i={li} /> : <i className="lg-key pane-key" />}
                      name={d.name(params)}
                      value={o.note ? `${vals}  ·  ${o.note}` : vals}
                      hidden={hidden.has(d.k)}
                      eye={() => toggleHidden(d.k)}
                      gear={hasSettings(d) ? () => setEditing(d.k) : undefined}
                      remove={() => toggleInd(d.k)}
                    />
                  );
                })}
              </div>
              {mk && (
                <div className="lg-row">
                  <span className="k">Big trades</span>
                  {mk.b > 0 && (
                    <span className="num"><span className="up-glyph">▲</span> {mk.b} buy{mk.b > 1 ? "s" : ""} {fmtUsd(mk.bu)}</span>
                  )}
                  {mk.s > 0 && (
                    <span className="num"><span className="down-glyph">▼</span> {mk.s} sell{mk.s > 1 ? "s" : ""} {fmtUsd(mk.su)}</span>
                  )}
                </div>
              )}
            </div>
          )}
          {geo && lc && paneTop("vol") != null && (
            <div className="pane-label" style={{ top: paneTop("vol")! + 2 }}>
              Volume <span className="num ink">{lc.v ? fmtVol(unit, lc.v) : "—"}</span>
              <LgActs name="Volume" remove={() => toggleInd("vol")} />
            </div>
          )}
          {geo &&
            lc &&
            geo.panes.map((p) => {
              if (p.kind === "price" || p.kind === "vol") return null;
              const d = STUDY[p.kind], o = studies[p.kind];
              if (!o) return null;
              const many = o.plots.length > 1;
              return (
                <div key={p.kind} className="pane-label" style={{ top: p.top + 2 }}>
                  {!many && <Key d={d} p={o.plots[0]} i={li} />} {d.name(params)}
                  {o.plots.map((pl) => (
                    <span key={pl.name} className="pl-val">
                      {many && (pl.style === "hist" ? <span className="faint">{pl.name}</span> : <><Key d={d} p={pl} i={li} /> {pl.name}</>)}{" "}
                      <span className="num ink">{paneVal(d, at(pl.s))}</span>
                    </span>
                  ))}
                  <LgActs name={d.name(params)} gear={hasSettings(d) ? () => setEditing(d.k) : undefined} remove={() => toggleInd(d.k)} />
                </div>
              );
            })}
          {geo &&
            geo.panes.map((p) =>
              p.manual ? (
                <button
                  key={p.kind}
                  className="chip auto-chip"
                  style={{ left: geo.plotW + 6, top: p.top + p.h - (p.kind === "price" ? 26 : 22) }}
                  onClick={() => {
                    setScale(p.kind, null);
                    area.current?.focus({ preventScroll: true });
                  }}
                  title={`Fit the ${p.kind === "price" ? "price" : p.kind === "vol" ? "volume" : STUDY[p.kind].name(params)} axis to what's in view again (or double-click the axis)`}
                >
                  Auto
                </button>
              ) : null,
            )}
          {geo && !geo.live && (
            <button className="chip rt-chip" style={{ left: geo.plotW - 40, top: geo.price.top + geo.price.h - 32 }} onClick={() => {
                goLive();
                area.current?.focus({ preventScroll: true });
              }} title="Scroll to the newest candle (End)" aria-label="Scroll to the newest candle">
              <LiveIcon />
            </button>
          )}
          {geo && selDrawing && (
            <StyleBar
              d={selDrawing}
              change={(patch, merge) => changeDrawing(selDrawing.id, patch, merge)}
              remove={() => deleteDrawing(selDrawing.id)}
              place={barPlace(geo, drawnSegments(geo, selDrawing, () => frameOf(geo)))}
              settings={() => setDrawEdit(selDrawing.id)}
              focusText={textFor === selDrawing.id}
            />
          )}
          {geo && drawEditD && (
            <DrawSettings
              key={drawEditD.id}
              d={drawEditD}
              change={(o, merge) => changeDrawing(drawEditD.id, { opts: withOptions(drawEditD, o) }, merge)}
              reset={() => changeDrawing(drawEditD.id, { opts: defaultOptions(drawEditD.type) })}
              close={closeDrawEdit}
              top={geo.price.top + 30}
            />
          )}
          {geo && selAlertObj && (
            <Floating
              className="style-bar"
              place={(w, h) => {
                const y = geo.yOf(alertLines.find((a) => a.id === selAlertObj.id)?.price ?? selAlertObj.price);
                return barPlace(geo, [[0, y, geo.plotW, y]], geo.plotW - w / 2 - 8)(w, h);
              }}
              role="toolbar"
              aria-label="The selected alert"
            >
              <span className="sb-name">
                🔔 Rings when {ticker} {selAlertObj.dir === "up" ? "rises" : "falls"} to <span className="num ink">{fmtUnit(selAlertObj.unit, selAlertObj.price)}</span>
              </span>
              <span className="faint">drag to move</span>
              <button
                onClick={() => {
                  removeAlert(selAlertObj.id);
                  setSelAlert(null);
                }}
                title="Remove this alert (Del)"
              >
                Remove
              </button>
            </Floating>
          )}
          {geo && editing && (
            <IndSettings
              key={editing}
              which={editing}
              params={params}
              change={(p) => setPrefs({ chartParams: { ...getPrefs().chartParams, ...p } })}
              changeTc={(id, p) => {
                const all = getPrefs().chartTc;
                setPrefs({ chartTc: { ...all, [id]: p ? { ...all[id], ...p } : {} } });
              }}
              close={closeEditing}
              top={geo.price.top + 30}
            />
          )}
          {geo && cmenu && <Menu items={menuItems(cmenu)} x={cmenu.x} y={cmenu.y} close={closeMenu} label="Chart menu" />}
          {hint && <div className="plot-hint">{hint}</div>}
          {busyMsg && <div className="plot-msg">Loading the chart…</div>}
          {load.state === "error" && !rows.length && <div className="plot-msg">No chart right now: {load.msg}.</div>}
          {load.state === "ok" && complete && !rows.length && <div className="plot-msg">No trades since our data starts.</div>}
          {load.state === "ok" && !complete && !rows.length && <div className="plot-msg">Looking for this coin&apos;s last trade…</div>}
        </div>
      </div>
      <p className="chart-hint faint">
        <span className="desk">
          Drag to move the chart (up and down too), scroll to zoom, drag or scroll any axis to stretch it, double-click an axis to fit it again, right-click for more. Keys: ← → step, + − zoom, Home reset, Alt+T/H/V/F draw, Alt+A alert, Ctrl+Z undo; type a ticker to switch coins.
        </span>
        <span className="touch">Drag to pan, pinch to zoom, tap a candle for its numbers.</span>
      </p>
      {search != null && <SymbolSearch initial={search} close={closeSearch} />}
    </section>
  );
}

function sameDay(a: number, b: number): boolean {
  return new Date(a * 1000).toDateString() === new Date(b * 1000).toDateString();
}

/** An axis price: as many decimals as the ticks' spacing needs, no more. */
function fmtTick(unit: Unit, v: number, d: number): string {
  const a = Math.abs(v);
  if (!(d > 0)) return fmtUnit(unit, v);
  if (a > 0 && a < 0.001) {
    const sig = clamp(Math.ceil(Math.log10(a / d)) + 1, 2, 6);
    return withUnit(unit, smallNumber(v, sig));
  }
  const dec = clamp(Math.ceil(-Math.log10(d) - 1e-9), 0, 8);
  return withUnit(unit, v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec }));
}

/** A plot's color at candle i: a trend's follows its direction. */
function plotCol(p: Plot, i: number): ColKey {
  return p.style === "trend" ? ((p.dir?.[i] ?? 1) > 0 ? "up" : "down") : p.col;
}

/** An indicator's key in the legend and the menu: its line's color and dash. */
function Key({ d, p, i = -1 }: { d: StudyDef; p: Plot; i?: number }) {
  if (d.keyCls) return <i className={`lg-key ${d.keyCls}`} />;
  const style = p.style === "dots" || (p.dash && p.dash[0] <= 2) ? "dotted" : p.dash ? "dashed" : "solid";
  return <i className="lg-key" style={{ borderTopColor: COL_VAR[plotCol(p, i)], borderTopStyle: style }} />;
}

/** The indicators menu: a search, then what goes on the price and what gets a pane. */
function IndMenu({ left, params, on, studies, toggle, gear }: {
  left: number;
  params: StudyParams;
  on: Set<IndKey>;
  /** What's switched on, as drawn: an imported overlay's key shows the color it was given. */
  studies: Studies;
  toggle: (k: IndKey) => void;
  gear: (k: IndKey) => void;
}) {
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // Not on touch screens, where it would pop the keyboard up.
    if (window.matchMedia?.("(hover: hover)").matches) input.current?.focus({ preventScroll: true });
  }, []);
  const t = q.trim().toLowerCase();
  const match = (d: StudyDef) => !t || `${d.menu(params)} ${d.name(params)} ${d.title ?? ""} ${d.words ?? ""}`.toLowerCase().includes(t);
  // By kind, as TradingView groups them; within each, ours first.
  const groups = MENU_GROUPS.map(([g, h]) => ({ h, list: STUDIES.filter((d) => d.group === g && match(d)) }));
  return (
    <div className="ind-menu ind-pick" role="menu" style={{ left }}>
      <label className="ind-q">
        <SearchIcon />
        <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search indicators" aria-label="Search indicators" />
        {on.size > 0 && <span className="faint">{on.size} on</span>}
      </label>
      <div className="ind-list">
        {groups.map((g) =>
          g.list.length ? (
            <div key={g.h} role="group" aria-label={g.h}>
              <div className="ind-h">{g.h}</div>
              {g.list.map((d) => (
                <IndRow key={d.k} def={d} params={params} on={on.has(d.k)} out={studies[d.k]} toggle={() => toggle(d.k)} gear={hasSettings(d) ? () => gear(d.k) : undefined} />
              ))}
            </div>
          ) : null,
        )}
        {!groups.some((g) => g.list.length) && <div className="ind-none faint">No indicator matches “{q.trim()}”.</div>}
      </div>
    </div>
  );
}

function IndRow({ def, params, on, out, toggle, gear }: { def: StudyDef; params: StudyParams; on: boolean; out?: StudyOut; toggle: () => void; gear?: () => void }) {
  // An overlay's key, from its plots' look (ours computed on no candles: cheap). An imported one's color
  // is only given when it goes on (each starts the series one further along): on, the one it got;
  // off, grey in its line's style, not the first series color they would all share.
  const tcKey = (): Plot | undefined => {
    if (on && out?.plots[0]) return out.plots[0];
    const pl = tcLook(def);
    return pl && { ...pl, col: "ink3" };
  };
  const look = def.where === "price" && def.calc ? (def.tc ? tcKey() : def.calc([], params).plots[0]) ?? null : null;
  const label = def.menu(params);
  return (
    <div className="ind-line">
      <label className="ind-row" role="menuitemcheckbox" aria-checked={on}>
        <input type="checkbox" checked={on} onChange={toggle} />
        {look ? <Key d={def} p={look} /> : def.k === "trades" ? <span className="tri-key">▲▼</span> : def.k === "hl" ? <span className="tri-key">H L</span> : <i className="lg-key pane-key" />}
        <span>{label}</span>
      </label>
      {gear && (
        <button className="ind-gear" onClick={gear} title={`${label} settings`} aria-label={`${label} settings`}>
          <GearIcon />
        </button>
      )}
    </div>
  );
}
