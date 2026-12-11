// TradeCanvas's drawing tools (MIT, vendored unchanged under
// src/vendor/tradecanvas/core/drawings) on our chart: their geometry, hit
// tests, handles and labels; our store (drawings.ts), pointer handling,
// toolbar and style bar. The seven we already had keep ours, as the
// indicators we had did: trend line, ray, horizontal and vertical lines,
// Fibonacci retracement, rectangle, measure.
//
// A drawing keeps our points: a time in seconds (the middle of a candle when
// snapped) and a price, so they read as ours do across intervals. TradeCanvas
// sees a bar's time in ms, its bars being our candles; a tool kept to the
// screen sees shares of the plot, as we store them.

import type { AnchorPoint, DrawingOptionDefs, DrawingOptions, DrawingPlugin, DrawingState, IconDef, OHLCBar, Point, Theme, ViewportState } from "@tradecanvas/commons";
import { DEFAULT_DRAWING_STYLE, DRAWING_TOOL_ICONS, newDrawingOptions, resolveDrawingOptions, sanitizeDrawingOptions } from "@tradecanvas/commons";
import { DrawingCreator, type CreationStep } from "@/vendor/tradecanvas/core/drawings/DrawingCreator";
import { beginExtent, endExtent, setDrawingPlot } from "@/vendor/tradecanvas/core/drawings/drawingLook";
import { drawAnchorHandles, setHandleFocus } from "@/vendor/tradecanvas/core/drawings/handles";
import { pixelToScreenPoint, screenPointToPixel } from "@/vendor/tradecanvas/core/drawings/screenAnchors";
import { priceToY, timeToX } from "@/vendor/tradecanvas/core/viewport/ScaleMapping";
import { setDrawingTheme } from "@/vendor/tradecanvas/core/drawings/tools/labels";
import { AnchoredVWAPTool } from "@/vendor/tradecanvas/core/drawings/tools/AnchoredVWAP";
import { ArrowMarkTool, CalloutTool, FlagTool, IconTool, NoteTool } from "@/vendor/tradecanvas/core/drawings/tools/annotations";
import { ArrowTool } from "@/vendor/tradecanvas/core/drawings/tools/Arrow";
import { CircleTool } from "@/vendor/tradecanvas/core/drawings/tools/Circle";
import { CrossLineTool } from "@/vendor/tradecanvas/core/drawings/tools/CrossLine";
import { SineLineTool, TimeCyclesTool } from "@/vendor/tradecanvas/core/drawings/tools/cycles";
import { CyclicLinesTool } from "@/vendor/tradecanvas/core/drawings/tools/CyclicLines";
import { DateAndPriceRangeTool } from "@/vendor/tradecanvas/core/drawings/tools/DateAndPriceRange";
import { DateRangeTool } from "@/vendor/tradecanvas/core/drawings/tools/DateRange";
import { DisjointChannelTool } from "@/vendor/tradecanvas/core/drawings/tools/DisjointChannel";
import {
  ElliottCorrectionTool, ElliottDoubleComboTool, ElliottImpulseTool, ElliottTriangleTool, ElliottTripleComboTool, ElliottWaveTool,
} from "@/vendor/tradecanvas/core/drawings/tools/ElliottWave";
import { EllipseTool } from "@/vendor/tradecanvas/core/drawings/tools/Ellipse";
import { ExtendedLineTool } from "@/vendor/tradecanvas/core/drawings/tools/ExtendedLine";
import { FibChannelTool } from "@/vendor/tradecanvas/core/drawings/tools/FibChannel";
import { FibExtensionTool } from "@/vendor/tradecanvas/core/drawings/tools/FibExtension";
import { FibArcsTool, FibCirclesTool, FibSpiralTool, FibWedgeTool, GannSquareTool, PitchfanTool } from "@/vendor/tradecanvas/core/drawings/tools/fibGeometry";
import { FibSpeedResistanceFanTool } from "@/vendor/tradecanvas/core/drawings/tools/FibSpeedResistanceFan";
import { FibTimeZonesTool } from "@/vendor/tradecanvas/core/drawings/tools/FibTimeZones";
import { FlatTopBottomTool } from "@/vendor/tradecanvas/core/drawings/tools/FlatTopBottom";
import { BarsPatternTool, ForecastTool, ProjectionTool } from "@/vendor/tradecanvas/core/drawings/tools/forecast";
import { ArcTool, BrushTool, CurveTool, HighlighterTool, PathTool, PolylineTool } from "@/vendor/tradecanvas/core/drawings/tools/freehand";
import { GannBoxTool } from "@/vendor/tradecanvas/core/drawings/tools/GannBox";
import { GannFanTool } from "@/vendor/tradecanvas/core/drawings/tools/GannFan";
import { HorizontalRayTool } from "@/vendor/tradecanvas/core/drawings/tools/HorizontalRay";
import { InfoLineTool } from "@/vendor/tradecanvas/core/drawings/tools/InfoLine";
import { AnchoredNoteTool, AnchoredTextTool, BalloonTool, SignpostTool } from "@/vendor/tradecanvas/core/drawings/tools/markers";
import { ParallelChannelTool } from "@/vendor/tradecanvas/core/drawings/tools/ParallelChannel";
import { ABCDPatternTool, CypherPatternTool, HeadAndShouldersTool, ThreeDrivesTool, XABCDPatternTool } from "@/vendor/tradecanvas/core/drawings/tools/patterns";
import { ModifiedSchiffPitchforkTool, PitchforkTool, SchiffPitchforkTool } from "@/vendor/tradecanvas/core/drawings/tools/Pitchfork";
import { PriceLabelTool } from "@/vendor/tradecanvas/core/drawings/tools/PriceLabel";
import { PriceRangeTool } from "@/vendor/tradecanvas/core/drawings/tools/PriceRange";
import { RegressionChannelTool } from "@/vendor/tradecanvas/core/drawings/tools/RegressionChannel";
import { RiskRewardTool } from "@/vendor/tradecanvas/core/drawings/tools/RiskReward";
import { RotatedRectangleTool } from "@/vendor/tradecanvas/core/drawings/tools/RotatedRectangle";
import { TextAnnotationTool } from "@/vendor/tradecanvas/core/drawings/tools/TextAnnotation";
import { TrendAngleTool } from "@/vendor/tradecanvas/core/drawings/tools/TrendAngle";
import { TriangleTool } from "@/vendor/tradecanvas/core/drawings/tools/Triangle";
import { VolumeProfileRangeTool } from "@/vendor/tradecanvas/core/drawings/tools/VolumeProfileRange";
import type { Candle } from "./candles";
import { MAX_POINTS, type DrawKind, type Pt, type TcDrawing, type Unit } from "./drawings";

const PLUGINS: DrawingPlugin[] = [
  new ExtendedLineTool(), new InfoLineTool(), new TrendAngleTool(), new HorizontalRayTool(), new CrossLineTool(),
  new ParallelChannelTool(), new RegressionChannelTool(), new DisjointChannelTool(), new FlatTopBottomTool(),
  new FibExtensionTool(), new FibChannelTool(), new FibTimeZonesTool(), new FibSpeedResistanceFanTool(), new FibArcsTool(),
  new FibCirclesTool(), new FibSpiralTool(), new FibWedgeTool(),
  new PitchforkTool(), new SchiffPitchforkTool(), new ModifiedSchiffPitchforkTool(), new GannFanTool(), new GannBoxTool(),
  new GannSquareTool(), new PitchfanTool(), new CyclicLinesTool(), new TimeCyclesTool(), new SineLineTool(),
  new XABCDPatternTool(), new ABCDPatternTool(), new HeadAndShouldersTool(), new CypherPatternTool(), new ThreeDrivesTool(),
  new ElliottWaveTool(), new ElliottImpulseTool(), new ElliottCorrectionTool(), new ElliottTriangleTool(),
  new ElliottDoubleComboTool(), new ElliottTripleComboTool(),
  new RiskRewardTool(), new AnchoredVWAPTool(), new VolumeProfileRangeTool(), new ForecastTool(), new ProjectionTool(),
  new BarsPatternTool(), new PriceRangeTool(), new DateRangeTool(), new DateAndPriceRangeTool(),
  new RotatedRectangleTool(), new CircleTool(), new EllipseTool(), new TriangleTool(), new PolylineTool(), new CurveTool(),
  new ArcTool(), new BrushTool(), new HighlighterTool(), new PathTool(),
  new TextAnnotationTool(), new PriceLabelTool(), new ArrowTool(), new NoteTool(), new CalloutTool(), new FlagTool(),
  new ArrowMarkTool(), new IconTool(), new SignpostTool(), new BalloonTool(), new AnchoredTextTool(), new AnchoredNoteTool(),
];

/** Each of TradeCanvas's tools we draw with, by its type. */
export const TC_TOOLS: ReadonlyMap<string, DrawingPlugin> = new Map(PLUGINS.map((p) => [p.descriptor.type, p]));

// The bars the tools that read them (anchored VWAP, volume profile, regression
// channel, a position) see: the candles of the frame being drawn or clicked.
let bars: OHLCBar[] = [];
const barsOf = new WeakMap<Candle[], OHLCBar[]>();
for (const p of PLUGINS) p.setDataGetter?.(() => bars);

/** Tools we draw with our own code (drawings.ts), by TradeCanvas's type. */
export type OwnTool = DrawKind | "measure";
const OWN: Record<string, OwnTool> = {
  trendLine: "trend",
  ray: "ray",
  horizontalLine: "hline",
  verticalLine: "vline",
  fibRetracement: "fib",
  rectangle: "rect",
  measure: "measure",
};

/** A drawing tool: one of ours, or one of TradeCanvas's ("tc." and its type). */
export type ToolKey = OwnTool | `tc.${string}`;
export const isTcTool = (k: string): k is `tc.${string}` => k.startsWith("tc.");
export const tcType = (k: `tc.${string}`) => k.slice(3);

export type ToolEntry = { k: ToolKey; type: string; label: string; heading?: string; keys?: string };
export type ToolGroup = { key: string; label: string; tools: ToolEntry[] };

const HOTKEYS: Partial<Record<OwnTool, string>> = { trend: "Alt+T", hline: "Alt+H", vline: "Alt+V", fib: "Alt+F" };

/** The toolbar's groups, as TradeCanvas's toolbar has them (its widgetConfig), ours in their places. */
const GROUP_DEFS: [key: string, label: string, tools: [type: string, label: string, heading?: string][]][] = [
  ["lines", "Lines", [
    ["trendLine", "Trend line", "Lines"], ["ray", "Ray"], ["extendedLine", "Extended line"], ["infoLine", "Info line"], ["trendAngle", "Trend angle"],
    ["horizontalLine", "Horizontal line", "Horizontal and vertical"], ["horizontalRay", "Horizontal ray"], ["verticalLine", "Vertical line"], ["crossLine", "Cross line"],
    ["parallelChannel", "Parallel channel", "Channels"], ["regressionChannel", "Regression channel"], ["disjointChannel", "Disjoint channel"], ["flatTopBottom", "Flat top/bottom"],
  ]],
  ["fib", "Fibonacci and Gann", [
    ["fibRetracement", "Fib retracement", "Fibonacci"], ["fibExtension", "Trend-based fib extension"], ["fibChannel", "Fib channel"], ["fibTimeZones", "Fib time zones"],
    ["fibSpeedResistanceFan", "Fib speed resistance fan"], ["fibArcs", "Fib speed resistance arcs"], ["fibCircles", "Fib circles"], ["fibSpiral", "Fib spiral"], ["fibWedge", "Fib wedge"],
    ["pitchfork", "Pitchfork", "Gann and pitchforks"], ["schiffPitchfork", "Schiff pitchfork"], ["modifiedSchiffPitchfork", "Modified Schiff pitchfork"],
    ["gannFan", "Gann fan"], ["gannBox", "Gann box"], ["gannSquare", "Gann square"], ["pitchfan", "Pitchfan"],
    ["cyclicLines", "Cyclic lines", "Cycles"], ["timeCycles", "Time cycles"], ["sineLine", "Sine line"],
  ]],
  ["patterns", "Patterns", [
    ["xabcdPattern", "XABCD pattern", "Patterns"], ["abcdPattern", "ABCD pattern"], ["headAndShoulders", "Head and shoulders"], ["cypherPattern", "Cypher pattern"],
    ["threeDrives", "Three drives pattern"],
    ["elliottWave", "Elliott wave", "Elliott waves"], ["elliottImpulse", "Elliott impulse wave (12345)"], ["elliottCorrection", "Elliott correction wave (ABC)"],
    ["elliottTriangle", "Elliott triangle wave (ABCDE)"], ["elliottDoubleCombo", "Elliott double combo wave (WXY)"], ["elliottTripleCombo", "Elliott triple combo wave (WXYXZ)"],
  ]],
  ["forecast", "Forecasting and measuring", [
    ["riskReward", "Long/short position", "Forecasting"], ["anchoredVWAP", "Anchored VWAP"], ["volumeProfileRange", "Fixed range volume profile"],
    ["forecast", "Forecast"], ["projection", "Projection"], ["barsPattern", "Bars pattern"],
    ["priceRange", "Price range", "Measuring"], ["dateRange", "Date range"], ["dateAndPriceRange", "Date and price range"], ["measure", "Measure (Shift+drag)"],
  ]],
  ["shapes", "Shapes and brushes", [
    ["rectangle", "Rectangle", "Shapes"], ["rotatedRectangle", "Rotated rectangle"], ["circle", "Circle"], ["ellipse", "Ellipse"], ["triangle", "Triangle"],
    ["polyline", "Polyline"], ["curve", "Curve"], ["arc", "Arc"],
    ["brush", "Brush", "Brushes"], ["highlighter", "Highlighter"], ["path", "Path"],
  ]],
  ["notes", "Text and notes", [
    ["text", "Text", "Text"], ["anchoredText", "Anchored text"], ["note", "Note"], ["anchoredNote", "Anchored note"], ["callout", "Callout"],
    ["balloon", "Balloon"], ["signpost", "Signpost"], ["priceLabel", "Price label"],
    ["arrow", "Arrow", "Marks"], ["arrowMark", "Arrow mark"], ["flag", "Flag mark"], ["icon", "Icon"],
  ]],
];

export const TOOL_GROUPS: ToolGroup[] = GROUP_DEFS.map(([key, label, tools]) => ({
  key,
  label,
  tools: tools
    .filter(([type]) => OWN[type] || TC_TOOLS.has(type))
    .map(([type, label, heading]) => {
      const own = OWN[type];
      return { k: own ?? (`tc.${type}` as const), type, label, heading, keys: own ? HOTKEYS[own] : undefined };
    }),
}));

/** Every tool on the toolbar, by key. */
export const TOOL_BY_KEY = new Map(TOOL_GROUPS.flatMap((g) => g.tools.map((t) => [t.k, t] as const)));

/** A tool's icon, from TradeCanvas's icon set. */
export const toolIcon = (type: string): IconDef | undefined => DRAWING_TOOL_ICONS[type];

/** Tools whose whole point is their text: it's asked for as soon as one is placed. */
const TEXT_FIRST = new Set(["text", "anchoredText", "note", "anchoredNote", "callout", "balloon", "signpost"]);
export const textFirst = (type: string) => TEXT_FIRST.has(type);
/** Whether a drawing of this type shows a text of its own. */
export const takesText = (type: string) => TEXT_FIRST.has(type) || !!TC_TOOLS.get(type)?.descriptor.text;

/** A tool's name, as the style bar and the menu say it. */
export function tcName(type: string): string {
  for (const g of TOOL_GROUPS) for (const t of g.tools) if (t.type === type) return t.label.replace(/ \(.*\)$/, "");
  return TC_TOOLS.get(type)?.descriptor.name ?? type;
}

/** A tool's settings beyond the shared style, and a drawing's values of them (defaults filled in). */
export function tcOptionDefs(type: string): DrawingOptionDefs {
  return TC_TOOLS.get(type)?.descriptor.options ?? {};
}
export function tcOptions(d: TcDrawing): DrawingOptions {
  return resolveDrawingOptions(tcOptionDefs(d.type), d.opts);
}
/** A drawing's options with `patch` applied, cleaned as TradeCanvas cleans them. */
export function withOptions(d: TcDrawing, patch: DrawingOptions | null): DrawingOptions | undefined {
  if (!patch) return undefined;
  const next = sanitizeDrawingOptions(tcOptionDefs(d.type), { ...d.opts, ...patch });
  return Object.keys(next).length ? next : undefined;
}

/** A new drawing's options: its tool's defaults, written out where TradeCanvas keeps them (undefined: none). */
export function defaultOptions(type: string): DrawingOptions | undefined {
  const o = newDrawingOptions(tcOptionDefs(type), {});
  return Object.keys(o).length ? o : undefined;
}

const onScreen = (type: string) => TC_TOOLS.get(type)?.descriptor.anchoring === "screen";

/** A tool (or indicator) that throws is reported once per name and step, not on every frame or pointer move. */
const warned = new Set<string>();
export function warnOnce(what: string, step: string, e: unknown) {
  const k = `${what}|${step}`;
  if (warned.has(k)) return;
  warned.add(k);
  console.warn(`${what} failed to ${step}:`, e);
}

/** What the tools are drawn and clicked on: the price pane, our candles as their bars. */
export type TcFrame = { vp: ViewportState; step: number };

/** A frame over the price pane (see tcViewport), with our candles as its bars. */
export function tcFrame(vp: ViewportState, rows: Candle[], step: number): TcFrame {
  let b = barsOf.get(rows);
  if (!b) {
    b = rows.map((r) => ({ time: r.t * 1000, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v }));
    barsOf.set(rows, b);
  }
  bars = b;
  return { vp: { ...vp, data: b }, step };
}

function anchorOf(p: Pt, screen: boolean, step: number): AnchorPoint {
  return screen ? { time: p.t, price: p.p } : { time: (p.t - step / 2) * 1000, price: p.p };
}
function ptOf(a: AnchorPoint, screen: boolean, step: number): Pt {
  return screen ? { t: a.time, p: a.price } : { t: a.time / 1000 + step / 2, p: a.price };
}

/** A drawing as TradeCanvas's state, in `color` (a CSS color). */
export function tcState(d: TcDrawing, step: number, color = DEFAULT_DRAWING_STYLE.color): DrawingState {
  const screen = onScreen(d.type);
  return {
    id: d.id || DRAFT,
    type: d.type,
    anchors: d.pts.map((p) => anchorOf(p, screen, step)),
    style: {
      ...DEFAULT_DRAWING_STYLE,
      color,
      lineWidth: 1.5,
      lineStyle: d.dash === "dash" ? "dashed" : d.dash === "dot" ? "dotted" : "solid",
      text: d.text,
    },
    visible: true,
    locked: !!d.locked,
    options: d.opts,
  };
}
const DRAFT = "draft";

// What each drawing covered beyond its points when last drawn (its tags, its
// handles), as TradeCanvas notes it: the style bar keeps clear of that too.
const covered = new Map<string, { x: number; y: number; width: number; height: number }>();

/** Draw one drawing (`selected`: with its handles). A drawing whose tool fails is skipped, not the frame. */
export function renderTc(ctx: CanvasRenderingContext2D, f: TcFrame, d: TcDrawing, color: string, selected: boolean, theme: Theme) {
  const plugin = TC_TOOLS.get(d.type);
  if (!plugin) return;
  const state = tcState(d, f.step, color);
  const plot = f.vp.chartRect;
  ctx.save();
  ctx.beginPath();
  ctx.rect(plot.x, plot.y, plot.width, plot.height);
  ctx.clip();
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  setDrawingTheme(theme);
  setDrawingPlot(plot);
  setHandleFocus({ primary: selected ? state.id : null, hover: null, drag: null });
  beginExtent();
  try {
    plugin.render(ctx, state, f.vp, selected);
    // One point placed and no shape yet: the point shows anyway, as TradeCanvas shows it.
    if (!d.id && d.pts.length === 1) drawAnchorHandles(ctx, state, state.anchors.map((a) => pixelOf(a, d.type, f.vp)));
  } catch (e) {
    warnOnce(`drawing ${d.type}`, "draw", e);
  } finally {
    const box = endExtent();
    if (d.id && box) covered.set(d.id, box);
    else if (d.id) covered.delete(d.id);
    if (covered.size > 500) covered.clear();
    setHandleFocus(null);
    setDrawingPlot(null);
    setDrawingTheme(null);
    ctx.restore();
  }
}

/** Where one of a drawing's points is on screen. */
export function tcPixel(f: TcFrame, type: string, p: Pt): Point {
  return pixelOf(anchorOf(p, onScreen(type), f.step), type, f.vp);
}

function pixelOf(a: AnchorPoint, type: string, vp: ViewportState): Point {
  return onScreen(type) ? screenPointToPixel(a, vp) : { x: timeToX(a.time, vp), y: priceToY(a.price, vp) };
}

/** Does (x, y) touch the drawing (within `tol` px)? */
export function tcHit(f: TcFrame, d: TcDrawing, x: number, y: number, tol = 6): boolean {
  const plugin = TC_TOOLS.get(d.type);
  if (!plugin) return false;
  try {
    return plugin.hitTest({ x, y }, tcState(d, f.step), f.vp, tol);
  } catch (e) {
    warnOnce(`drawing ${d.type}`, "hit-test", e);
    return false;
  }
}

/** The handle of a drawing under (x, y), or -1. */
export function tcHandleAt(f: TcFrame, d: TcDrawing, x: number, y: number, tol = 8): number {
  const plugin = TC_TOOLS.get(d.type);
  if (!plugin) return -1;
  try {
    return plugin.hitTestAnchor({ x, y }, tcState(d, f.step), f.vp, tol);
  } catch (e) {
    warnOnce(`drawing ${d.type}`, "hit-test its handles", e);
    return -1;
  }
}

/** The drawing with handle `i` moved to `p` (a tool may reshape around it, or change its settings). */
export function tcMoveHandle(f: TcFrame, d: TcDrawing, i: number, p: Pt): TcDrawing {
  const plugin = TC_TOOLS.get(d.type);
  const screen = onScreen(d.type);
  if (plugin?.moveHandle) {
    const state = tcState(d, f.step);
    const moved = plugin.moveHandle({ ...state, anchors: state.anchors.map((a) => ({ ...a })) }, i, anchorOf(p, screen, f.step));
    const opts = moved.options && Object.keys(moved.options).length ? sanitizeDrawingOptions(plugin.descriptor.options, moved.options) : undefined;
    return { ...d, pts: moved.anchors.map((a) => ptOf(a, screen, f.step)), opts };
  }
  if (i < 0 || i >= d.pts.length) return d;
  return { ...d, pts: d.pts.map((q, k) => (k === i ? p : q)) };
}

/** The drawing moved by (dx, dy) px: in time and price (`mv`), or across the plot when kept to the screen. */
export function tcShift(f: TcFrame, d: TcDrawing, dx: number, dy: number, mv: (p: Pt) => Pt): TcDrawing {
  if (!onScreen(d.type)) return { ...d, pts: d.pts.map(mv) };
  const r = f.vp.chartRect;
  return { ...d, pts: d.pts.map((p) => ({ t: p.t + dx / r.width, p: p.p + dy / r.height })) };
}

/** Where a pointer at (x, y) puts a point of this tool: `snapped` (time and price), or a share of the plot. */
export function tcPoint(f: TcFrame, type: string, x: number, y: number, snapped: () => Pt): Pt {
  if (!onScreen(type)) return snapped();
  const a = pixelToScreenPoint({ x, y }, f.vp);
  return { t: a.time, p: a.price };
}

/** Whether the tool takes its points free-hand (no magnet). */
export const freehand = (type: string) => TC_TOOLS.get(type)?.descriptor.creation === "freehand";

/** The box round a drawing on screen, its points and what it last covered beyond them, as segments (what the style bar keeps clear of). */
export function tcSegments(f: TcFrame, d: TcDrawing): [number, number, number, number][] {
  const state = tcState(d, f.step);
  const ps = state.anchors.map((a) => pixelOf(a, d.type, f.vp));
  const box = covered.get(d.id);
  if (box) ps.push({ x: box.x, y: box.y }, { x: box.x + box.width, y: box.y + box.height });
  const xs = ps.map((p) => p.x), ys = ps.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return [[x0, y0, x1, y0], [x1, y0, x1, y1], [x1, y1, x0, y1], [x0, y1, x0, y0]];
}

/**
 * A drawing being made with the pointer (TradeCanvas's creator): a click per
 * point, a press-and-drag stroke, or a path ended by a double-click or Enter.
 * Points go in and come out as ours.
 */
export class TcMaker {
  private c = new DrawingCreator();
  private kind: string | null = null;

  get type(): string | null {
    return this.kind;
  }
  get count(): number {
    return this.c.current?.anchors.length ?? 0;
  }
  get active(): boolean {
    return this.c.current !== null;
  }

  /** A press at p (on screen at pos); `toScreen` places a point now, so a path ends on a click on its last one. */
  press(type: string, p: Pt, pos: Point, toScreen: (p: Pt) => Point): CreationStep {
    const plugin = TC_TOOLS.get(type);
    if (!plugin) return "cancel";
    if (this.kind !== type) {
      this.c.reset();
      this.kind = type;
    }
    const start = (): DrawingState => ({ id: DRAFT, type, anchors: [], style: { ...DEFAULT_DRAWING_STYLE }, visible: true, locked: false });
    return this.c.press(plugin, start, { time: p.t, price: p.p }, pos, (a) => toScreen({ t: a.time, p: a.price }));
  }
  move(p: Pt, pos: Point): boolean {
    return this.c.move({ time: p.t, price: p.p }, pos);
  }
  release(): CreationStep | null {
    return this.c.release();
  }
  finish(): CreationStep {
    return this.c.finish();
  }
  undoPoint(): boolean {
    return this.c.undoPoint();
  }
  reset() {
    this.c.reset();
    this.kind = null;
  }

  /** The drawing as it shows while being made (no id yet). */
  preview(unit: Unit): TcDrawing | null {
    const s = this.c.previewState();
    return s && this.kind ? { id: "", kind: "tc", type: this.kind, unit, pts: s.anchors.map((a) => ({ t: a.time, p: a.price })) } : null;
  }

  /** Take the finished drawing, with its tool's settings written out; the maker is empty after. */
  take(id: string, unit: Unit): TcDrawing | null {
    const type = this.kind;
    const s = this.c.take();
    this.kind = null;
    if (!s || !type) return null;
    const opts = defaultOptions(type);
    return {
      id,
      kind: "tc",
      type,
      unit,
      pts: s.anchors.slice(0, MAX_POINTS).map((a) => ({ t: a.time, p: a.price })),
      ...(opts ? { opts } : {}),
    };
  }
}

/** What the hint under the chart says while a tool is in hand. */
export function tcHint(type: string, placed: number): string {
  const plugin = TC_TOOLS.get(type);
  const name = tcName(type);
  if (!plugin) return "";
  const d = plugin.descriptor;
  if (d.creation === "freehand") return `${name}: press and drag to draw (Esc cancels)`;
  if (d.creation === "path") return placed ? `${name}: click the next point; double-click or Enter ends it (Esc cancels)` : `${name}: click each point; double-click or Enter ends it`;
  const n = d.requiredAnchors;
  if (n <= 1) return `${name}: click where it goes (Esc cancels)`;
  if (!placed) return n === 2 ? `${name}: drag from one end to the other, or click both ends` : `${name}: click its ${n} points`;
  return `${name}: click point ${placed + 1} of ${n} (Esc cancels, Ctrl+Z takes a point back)`;
}
