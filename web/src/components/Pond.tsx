"use client";

// The pond: every asset that traded in the chosen period (the last hour, 24
// hours or week) is a bubble wearing its logo. Area = its volume over the
// period (or the size of its move); the ring's color = its price change
// (down ← gray → up) over the period. The hour comes from the live feed, the
// day and the week from the stored candles (lib/window.ts), priced now by
// the feed. Each trade pulses the bubbles it touches and floats its size up
// from the bubble; a shark or whale sends a shockwave that shoves the
// neighbours.
//
// It's a toy too: grab a bubble and fling it (it knocks the others about
// and bounces off the walls), tap the water to make a splash, click a
// bubble for its card (price, the period's chart, a link to its page). Full
// screen fills the window. The hot list below is its table view (the hour).

import Link from "next/link";
import { forceCollide, forceManyBody, forceSimulation, forceX, forceY, type SimulationNodeDatum } from "d3-force";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Candle } from "@/lib/chart/candles";
import { coinHref } from "@/lib/coin";
import { faces, facesGen } from "@/lib/faces";
import { currentDenom, fmtPx, fmtVal, sparkIn, USD, useDenom, type Denom } from "@/lib/denom";
import { fmtPct, fmtInt, fmtAmount, tickerOf } from "@/lib/format";
import { avatarStops, initials, logoImage } from "@/lib/logos";
import { getPrefs, setPrefs, usePrefs, type Prefs } from "@/lib/prefs";
import { API_URL, live, useLive } from "@/lib/store";
import { ALGO, USD_STABLES, type AssetSum, type Meta, type Trade } from "@/lib/types";
import { useWindowData, type WindowData, type WinKey } from "@/lib/window";
import { AssetIcon, Unverified } from "./AssetIcon";
import { Delta } from "./Delta";
import { LikeButton, Watchers } from "./Social";
import { Sparkline } from "./Sparkline";
import { TipRow, Tooltip } from "./Tooltip";

const COUNTS = [30, 50, 100];
const FILL_SHARE = 0.5; // of the canvas area
const MOVE_FLOOR = 0.002; // sized by move, a coin that barely moved still shows
type Period = Prefs["pondPeriod"];
const PERIODS: { key: Period; label: string; short: string; text: string; win: WinKey | null }[] = [
  { key: "1h", label: "1H", short: "1h", text: "last hour", win: null },
  { key: "24h", label: "24H", short: "24h", text: "last 24 hours", win: "day" },
  { key: "1w", label: "1W", short: "1w", text: "last week", win: "week" },
];
const periodOf = (k: string) => PERIODS.find((p) => p.key === k) ?? PERIODS[0];
// The change that gets full color: hourly moves are mostly 1-3%; of the 50
// coins with the most volume on 2026-12-12, four in five moved under 9.4% in
// a day and under 29% in the week (ALGO itself fell 29% that week).
const CHANGE_FULL: Record<Period, number> = { "1h": 0.05, "24h": 0.1, "1w": 0.25 };
const HEIGHT = 480;
// Phones get a shorter pond, so the tape below it is in reach.
const heightFor = (w: number) => (w < 600 ? 360 : HEIGHT);
const CARD_W = 300;
const CARD_H = 300; // about: the card sizes itself
const TAU = Math.PI * 2;
// Text follows a bubble's size in steps this big (px), and never its pulses:
// laid out afresh every frame, at a size a hair off the last one's, it
// shimmered, and a pulse across a size threshold blinked it on and off.
const LABEL_STEP = 2;
const LABEL_MIN = 22; // radius from which the ticker shows
const PCT_MIN = 32; // and the change under it
// Room around the text in its sprite for the shadow (blur 3, offset 1).
const SPRITE_PAD = 7;
// Under a logo, where it has no paint (transparent corners, a letterboxed mark).
const LOGO_BASE = "#e9ebef";
// A logo drawn a little larger than its disc, so its own round edge is cut off.
const LOGO_ZOOM = 1.06;

/** A bubble's numbers for the period: its price now and its change over the
 * period (USD), and the period's swaps, volume, buys and sells (USD). */
type Item = { id: number; p: number | null; d: number | null; c: number | null; n: number; v: number; b: number; s: number };

type Node = SimulationNodeDatum & {
  id: number;
  r: number;
  tr: number;
  bump: number;
  hot: number; // 0..1, eased: hovered or open in the card
  dying: boolean;
  lr?: number; // the radius its text is laid out for (LABEL_STEP)
  lay?: Layout;
};
// A bubble's text, worked out once per size step and label.
type Layout = { key: string; fs: number; ps: number; ticker: boolean; pct: string; initials: number; sprite: Sprite | null };
// The text, drawn once: its top left and size, in px from the bubble's center.
type Sprite = { img: HTMLCanvasElement; x: number; y: number; w: number; h: number };
type Ring = { id: number; t0: number; color: string; strength: number };
type Float = { id: number; dx: number; t0: number; text: string; glyph: string; color: string };
type Splash = { x: number; y: number; t0: number };
type Drag = {
  id: number;
  offX: number;
  offY: number;
  x0: number;
  y0: number;
  moved: boolean;
  samples: { t: number; x: number; y: number }[];
};

type Palette = { up: string; down: string; mid: string; ink: string; ink2: string; ink3: string; surface: string; accent: string; arb: string };

function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return {
    up: v("--up"), down: v("--down"), mid: v("--mid"), ink: v("--ink"), ink2: v("--ink-2"), ink3: v("--ink-3"),
    surface: v("--surface"), accent: v("--accent"), arb: v("--arb"),
  };
}

function hex(c: string): [number, number, number] {
  const h = c.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function mix(a: string, b: string, t: number): string {
  const x = hex(a), y = hex(b);
  const m = (i: number) => Math.round(x[i] + (y[i] - x[i]) * t);
  return `rgb(${m(0)},${m(1)},${m(2)})`;
}

/** Lighter (t > 0, toward white) or darker (t < 0, toward black). */
function shade(fill: string, t: number): string {
  const m = fill.match(/\d+/g);
  const [r, g, b] = m && fill.startsWith("rgb") ? m.map(Number) : hex(fill);
  const to = t > 0 ? 255 : 0;
  const k = Math.abs(t);
  return `rgb(${Math.round(r + (to - r) * k)},${Math.round(g + (to - g) * k)},${Math.round(b + (to - b) * k)})`;
}

function changeColor(p: Palette, c: number | null, period: Period): string {
  if (c == null || !isFinite(c)) return p.mid;
  const t = Math.min(1, Math.abs(c) / CHANGE_FULL[period]) ** 0.6;
  return mix(p.mid, c >= 0 ? p.up : p.down, t);
}

/** rgb()/hex color with an alpha. */
function rgba(color: string, a: number): string {
  const m = color.match(/\d+/g);
  const [r, g, b] = m && color.startsWith("rgb") ? m.map(Number) : hex(color);
  return `rgba(${r},${g},${b},${a})`;
}

/** An asset's numbers for the period: the hour from the live feed, the day
 * and the week from the stored candles, priced now by the feed when it has
 * the asset (else by the server, a minute ago at most). */
function itemOf(period: Period, id: number, assets: Record<number, AssetSum>, win: WindowData | null): Item | undefined {
  const a = assets[id];
  const key = periodOf(period).win;
  if (!key) return a && { id, p: a.p, d: a.d, c: a.c1h, n: a.n, v: a.v, b: a.b, s: a.s };
  const r = win?.rows[id];
  if (!r) return undefined;
  const st = r[key];
  const p = a?.p ?? r.p;
  const c = p != null && st.then ? p / st.then - 1 : null;
  return { id, p, d: a?.d ?? r.d, c, n: st.n, v: st.v, b: st.b, s: st.s };
}

function itemsFor(period: Period, assets: Record<number, AssetSum>, win: WindowData | null): Record<number, Item> {
  const ids = periodOf(period).win ? Object.keys(win?.rows ?? {}) : Object.keys(assets);
  const out: Record<number, Item> = {};
  for (const k of ids) {
    const it = itemOf(period, Number(k), assets, win);
    if (it) out[it.id] = it;
  }
  return out;
}

/** The currency's own change over the period (0 for USD), to convert the
 * others' by: an asset up 2% while ALGO is up 5% is down ~2.9% in ALGO. */
function ownChange(d: Denom, period: Period, win: WindowData | null): number | null {
  if (d.key === "USD") return 0;
  const key = periodOf(period).win;
  if (!key) return d.c1h;
  const then = d.id == null ? null : win?.rows[d.id]?.[key].then;
  return then ? d.rate / then - 1 : null;
}

/** An asset's change over the period, in the chosen currency (the currency itself in USD). */
function moveOf(a: Item | undefined, d: Denom, own: number | null): number | null {
  if (!a || a.c == null || !isFinite(a.c)) return null;
  if (a.id === d.id || d.key === "USD") return a.c;
  return own == null ? null : (1 + a.c) / (1 + own) - 1;
}

/** Its change over each period, in the currency. */
function movesOf(id: number, d: Denom, assets: Record<number, AssetSum>, win: WindowData | null) {
  return PERIODS.map((p) => ({ p, c: moveOf(itemOf(p.key, id, assets, win), d, ownChange(d, p.key, win)) }));
}

function pondAssets(items: Record<number, Item>, focus: number | null, count: number): Item[] {
  const list = Object.values(items).filter((a) => a.id !== ALGO && !USD_STABLES.has(a.id) && a.v > 0);
  list.sort((a, b) => b.v - a.v);
  const top = list.slice(0, count);
  if (focus != null && !top.some((a) => a.id === focus) && items[focus]) top.push(items[focus]);
  return top;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export function Pond() {
  const section = useRef<HTMLElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const assets = useLive((s) => s.assets);
  const liveMeta = useLive((s) => s.meta);
  const prefs = usePrefs();
  const d = useDenom();
  const { data: win, error: winError } = useWindowData();
  const period: Period = periodOf(prefs.pondPeriod).key;
  const items = useMemo(() => itemsFor(period, assets, win), [period, assets, win]);
  const own = ownChange(d, period, win);
  // Names and logos: the feed's, and the stored candles' for coins quiet this hour.
  const meta = useMemo(() => (win ? { ...win.meta, ...liveMeta } : liveMeta), [win, liveMeta]);
  const [size, setSize] = useState({ w: 0, h: HEIGHT });
  const [hover, setHover] = useState<{ id: number; x: number; y: number } | null>(null);
  const [card, setCard] = useState<{ id: number; x: number; y: number; r: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [max, setMax] = useState(false);
  const count = COUNTS.includes(prefs.pondCount) ? prefs.pondCount : 50;

  const st = useRef({
    nodes: new Map<number, Node>(),
    rings: [] as Ring[],
    floats: [] as Float[],
    splashes: [] as Splash[],
    items: {} as Record<number, Item>,
    own: 0 as number | null, // the currency's own change over the period
    meta: {} as Record<number, Meta>,
    hover: null as number | null,
    card: null as number | null,
    drag: null as Drag | null,
    skipClick: false, // the click after a grab or a bubble click isn't a tap on the water
    period: "1h" as Period,
    palette: null as Palette | null,
    theme: "" as string | undefined,
    size: { w: 0, h: HEIGHT },
    sim: forceSimulation<Node>([]).stop(),
  });

  // Keep the latest data where the animation loop and the handlers can read it.
  st.current.items = items;
  st.current.own = own;
  st.current.meta = meta;
  st.current.hover = hover?.id ?? null;
  st.current.card = card?.id ?? null;
  st.current.period = period;
  st.current.size = size;

  // Size the canvas to its box (and the screen's pixel ratio). Full screen:
  // the box is the window, less the title and legend.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const measure = () => setSize({ w: el.clientWidth, h: max ? Math.max(240, el.clientHeight) : heightFor(el.clientWidth) });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, [max]);

  // Full screen: no page scroll under it; Escape closes the card, then it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (st.current.card != null) setCard(null);
      else setMax(false);
    };
    window.addEventListener("keydown", onKey);
    if (max) document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = "";
    };
  }, [max]);

  // Targets: which bubbles, how big.
  useEffect(() => {
    const s = st.current;
    const { w, h } = size;
    if (!w) return;
    const list = pondAssets(items, prefs.focus, count);
    const weight = (a: Item) =>
      prefs.pondSize === "move" ? Math.max(Math.abs(moveOf(a, d, own) ?? 0), MOVE_FLOOR) : a.v;
    const total = list.reduce((acc, x) => acc + weight(x), 0) || 1;
    const k = Math.sqrt((FILL_SHARE * w * h) / (Math.PI * total));
    const rmax = Math.min(w, h) * 0.2;
    const rmin = count > 60 || w < 600 ? 9 : 12;
    const keep = new Set<number>();
    for (const a of list) {
      keep.add(a.id);
      const tr = clamp(k * Math.sqrt(weight(a)), rmin, rmax);
      let n = s.nodes.get(a.id);
      if (!n) {
        const ang = Math.random() * Math.PI * 2;
        n = {
          id: a.id, r: 0, tr, bump: 0, hot: 0, dying: false,
          x: w / 2 + Math.cos(ang) * w * 0.35, y: h / 2 + Math.sin(ang) * h * 0.35,
        };
        s.nodes.set(a.id, n);
      }
      logoImage(a.id, meta[a.id]); // start loading it
      n.tr = tr;
      n.dying = false;
    }
    for (const n of s.nodes.values()) if (!keep.has(n.id)) n.dying = true;
    s.sim.nodes([...s.nodes.values()]);
  }, [items, size, prefs.focus, prefs.pondSize, count, d, own, meta]);

  // Trades: pulses, floating sizes, shockwaves.
  useEffect(() => {
    return live.onTrade((t: Trade, isLive: boolean) => {
      if (!isLive || document.hidden) return;
      const s = st.current;
      const p = s.palette;
      if (!p) return;
      const prefs = getPrefs();
      if (prefs.hideBots && t.bot) return;
      const now = performance.now();
      const strength = Math.min(1, t.tier / 4 + 0.15);
      for (const id of new Set(t.path)) {
        const n = s.nodes.get(id);
        if (!n || n.dying) continue;
        let color = p.accent;
        if (t.side === "arb") color = p.arb;
        else if (id === t.base) color = t.side === "buy" ? p.up : p.down;
        s.rings.push({ id, t0: now, color, strength });
        n.bump = Math.max(n.bump, 0.05 + 0.05 * t.tier);
        if (id === t.base || t.side === "arb") {
          if ((t.usd ?? 0) >= 5 && s.floats.length < 40) {
            const glyph = t.side === "arb" ? "⚡" : t.side === "buy" ? "▲" : "▼";
            const text = t.side === "arb" ? `${(t.profit ?? 0) >= 0 ? "+" : ""}${fmtAmount(t.profit ?? 0)}` : fmtVal(currentDenom(), t.usd);
            s.floats.push({ id, dx: (Math.random() - 0.5) * n.r, t0: now, text, glyph, color });
          }
        }
        if (t.tier >= 3 && id === t.base) {
          // Shockwave: shove the neighbours.
          push(s.nodes.values(), n.x ?? 0, n.y ?? 0, t.tier === 4 ? 60 : 25, n);
          s.sim.alpha(0.4);
        }
      }
    });
  }, []);

  // The animation loop.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const s = st.current;
    const dpr = window.devicePixelRatio || 1;
    const { w, h } = size;
    if (!w) return;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const collide = forceCollide<Node>().strength(0.9).iterations(3);
    // A wide box pulls less sideways, so the bubbles fill it edge to edge.
    const aspect = w / h;
    s.sim
      .force("x", forceX<Node>(w / 2).strength(0.012 / (aspect * aspect)))
      .force("y", forceY<Node>(h / 2).strength(0.01))
      // A mutual push spreads the pond over the whole box.
      // (by √r, so the big ones don't sweep the small ones into the walls).
      .force("spread", forceManyBody<Node>().strength((n) => -6 * Math.sqrt(n.r)).distanceMax(Math.min(w, h) * 0.6))
      .force("collide", collide)
      .alphaTarget(0.06)
      .velocityDecay(0.16);

    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const now = performance.now();
      // The page sets data-theme after this component's effects run, so the
      // loop notices a theme change itself and re-reads the colors.
      const theme = document.documentElement.dataset.theme;
      if (!s.palette || theme !== s.theme) {
        s.theme = theme;
        s.palette = readPalette();
      }
      const p = s.palette;
      const period = s.period;

      // Ease sizes; retire the bubbles that left the top list.
      let changed = false;
      for (const n of s.nodes.values()) {
        const target = n.dying ? 0 : n.tr;
        n.r += (target - n.r) * 0.1;
        n.bump *= 0.9;
        const hot = s.hover === n.id || s.card === n.id || s.drag?.id === n.id ? 1 : 0;
        n.hot += (hot - n.hot) * 0.2;
        if (n.dying && n.r < 0.6) {
          s.nodes.delete(n.id);
          changed = true;
        }
        // A little drift so the pond never sits still.
        n.vx = (n.vx ?? 0) + (Math.random() - 0.5) * 0.03;
        n.vy = (n.vy ?? 0) + (Math.random() - 0.5) * 0.03;
      }
      if (changed) s.sim.nodes([...s.nodes.values()]);
      const radius = (n: Node) => n.r * (1 + n.bump + 0.1 * n.hot);
      collide.radius((n) => radius(n) + 3);
      s.sim.tick();
      // Walls: a bubble that hits one bounces off it.
      for (const n of s.nodes.values()) {
        if (n.fx != null) continue;
        const rr = radius(n);
        const x = n.x ?? w / 2, y = n.y ?? h / 2;
        if (x < rr) { n.x = rr; if ((n.vx ?? 0) < 0) n.vx = -(n.vx ?? 0) * 0.6; }
        else if (x > w - rr) { n.x = w - rr; if ((n.vx ?? 0) > 0) n.vx = -(n.vx ?? 0) * 0.6; }
        if (y < rr) { n.y = rr; if ((n.vy ?? 0) < 0) n.vy = -(n.vy ?? 0) * 0.6; }
        else if (y > h - rr) { n.y = h - rr; if ((n.vy ?? 0) > 0) n.vy = -(n.vy ?? 0) * 0.6; }
        if (rr * 2 > Math.min(w, h)) { n.x = clamp(n.x!, 0, w); n.y = clamp(n.y!, 0, h); }
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const focus = getPrefs().focus;
      const denom = currentDenom();

      // Splashes: two ripples spreading from where the water was tapped.
      s.splashes = s.splashes.filter((sp) => now - sp.t0 < 900);
      for (const sp of s.splashes) {
        const age = (now - sp.t0) / 900;
        for (const lag of [0, 0.22]) {
          const a = age - lag;
          if (a <= 0) continue;
          ctx.beginPath();
          ctx.arc(sp.x, sp.y, 6 + a * 120, 0, Math.PI * 2);
          ctx.strokeStyle = p.ink2;
          ctx.globalAlpha = (1 - a) * 0.5;
          ctx.lineWidth = 2;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // Rings under the bubbles.
      s.rings = s.rings.filter((r) => now - r.t0 < 1100);
      for (const r of s.rings) {
        const n = s.nodes.get(r.id);
        if (!n) continue;
        const age = (now - r.t0) / 1100;
        const rad = n.r + 4 + age * (14 + 46 * r.strength);
        ctx.beginPath();
        ctx.arc(n.x!, n.y!, rad, 0, Math.PI * 2);
        ctx.strokeStyle = r.color;
        ctx.globalAlpha = (1 - age) * (0.35 + 0.5 * r.strength);
        ctx.lineWidth = 2 + 3 * r.strength * (1 - age);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;

      // The hovered or held bubble is drawn last, on top.
      const order = [...s.nodes.values()].sort((a, b) => a.hot - b.hot);
      for (const n of order) {
        const a = s.items[n.id];
        const rr = radius(n);
        if (rr < 1) continue;
        const c = moveOf(a, denom, s.own);
        const fill = changeColor(p, c, period);
        const dim = focus != null && focus !== n.id && s.card !== n.id;
        ctx.globalAlpha = dim ? 0.3 : 1;
        // The text's radius: the bubble's own, in steps, without the pulse.
        if (n.lr === undefined || Math.abs(n.r - n.lr) >= LABEL_STEP) n.lr = n.r;
        const m = s.meta[n.id];
        const img = logoImage(n.id, m);
        const label = tickerOf(m, n.id);
        const lay = layout(ctx, n, label, initials(m, n.id), c, !img, dpr);
        const glow = Math.max(n.bump * 40, n.hot * 26);
        drawBubble(ctx, n.id, n.x!, n.y!, rr, fill, glow, p.surface, img, lay);
        if (n.hot > 0.05 || focus === n.id) {
          ctx.beginPath();
          ctx.arc(n.x!, n.y!, rr + 3, 0, Math.PI * 2);
          ctx.strokeStyle = focus === n.id || s.card === n.id ? p.accent : p.ink;
          ctx.globalAlpha = (dim ? 0.3 : 1) * Math.max(n.hot, focus === n.id ? 1 : 0);
          ctx.stroke();
          ctx.globalAlpha = dim ? 0.3 : 1;
        }
        drawLabel(ctx, n.x!, n.y!, lay);
        ctx.globalAlpha = 1;
      }

      // Floating sizes rise and fade.
      s.floats = s.floats.filter((f) => now - f.t0 < 1600);
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (const f of s.floats) {
        const n = s.nodes.get(f.id);
        if (!n) continue;
        const age = (now - f.t0) / 1600;
        const x = n.x! + f.dx;
        const y = n.y! - n.r - 6 - age * 34;
        ctx.globalAlpha = age < 0.15 ? age / 0.15 : 1 - (age - 0.15) / 0.85;
        ctx.font = `600 12px ${faces().sans}`;
        const tw = ctx.measureText(f.text).width;
        const gw = 12;
        const bx = x - (tw + gw + 12) / 2;
        ctx.fillStyle = p.surface;
        roundRect(ctx, bx, y - 10, tw + gw + 12, 20, 10);
        ctx.fill();
        ctx.fillStyle = f.color;
        ctx.fillText(f.glyph, bx + 6, y + 0.5);
        ctx.fillStyle = p.ink;
        ctx.fillText(f.text, bx + 6 + gw, y + 0.5);
      }
      ctx.globalAlpha = 1;
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [size]);

  // ---- pointer: hover, grab and fling, click for the card, tap to splash ----

  const local = (e: React.PointerEvent | React.MouseEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  const hitAt = (x: number, y: number): number | null => {
    let found: number | null = null;
    for (const n of st.current.nodes.values()) {
      const rr = n.r * (1 + n.bump + 0.1 * n.hot);
      if (!n.dying && Math.hypot((n.x ?? 0) - x, (n.y ?? 0) - y) <= rr) found = n.id;
    }
    return found;
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const s = st.current;
    const { x, y } = local(e);
    const id = hitAt(x, y);
    s.drag = null;
    s.skipClick = false;
    if (id == null) return;
    const n = s.nodes.get(id)!;
    e.currentTarget.setPointerCapture(e.pointerId);
    s.drag = {
      id, offX: x - (n.x ?? 0), offY: y - (n.y ?? 0), x0: x, y0: y, moved: false,
      samples: [{ t: performance.now(), x, y }],
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const s = st.current;
    const { x, y } = local(e);
    const g = s.drag;
    if (g) {
      const n = s.nodes.get(g.id);
      if (!n) {
        s.drag = null;
        return;
      }
      if (!g.moved && Math.hypot(x - g.x0, y - g.y0) > 5) {
        g.moved = true;
        setDragging(true);
        setHover(null);
      }
      if (g.moved) {
        const { w, h } = s.size;
        n.fx = clamp(x - g.offX, n.r, w - n.r);
        n.fy = clamp(y - g.offY, n.r, h - n.r);
        s.sim.alpha(Math.max(s.sim.alpha(), 0.25));
      }
      const now = performance.now();
      g.samples.push({ t: now, x, y });
      while (g.samples.length > 2 && now - g.samples[0].t > 90) g.samples.shift();
      return;
    }
    if (e.pointerType !== "mouse") return;
    const id = hitAt(x, y);
    setHover(id == null ? null : { id, x: e.clientX, y: e.clientY });
  };

  const release = (e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    const s = st.current;
    const g = s.drag;
    s.drag = null;
    setDragging(false);
    if (!g) return;
    s.skipClick = true;
    const n = s.nodes.get(g.id);
    if (!n) return;
    n.fx = null;
    n.fy = null;
    if (g.moved) {
      if (cancelled) return;
      // Fling: the pointer's speed over its last ~90 ms, per frame.
      const a = g.samples[0], b = g.samples[g.samples.length - 1];
      const dt = Math.max(16, b.t - a.t);
      const sp = 16.7 / dt;
      const vx = (b.x - a.x) * sp, vy = (b.y - a.y) * sp;
      const v = Math.hypot(vx, vy), cap = 45;
      const k = v > cap ? cap / v : 1;
      n.vx = vx * k;
      n.vy = vy * k;
      s.sim.alpha(0.4);
    } else if (!cancelled) {
      setHover(null);
      const r = n.r * (1 + n.bump + 0.1 * n.hot);
      setCard(s.card === g.id ? null : { id: g.id, x: n.x ?? 0, y: n.y ?? 0, r });
    }
  };

  // A click on the water: close the card, or make a splash.
  const onClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const s = st.current;
    if (s.skipClick) {
      s.skipClick = false;
      return;
    }
    const { x, y } = local(e);
    if (hitAt(x, y) != null) return;
    if (s.card != null) {
      setCard(null);
      return;
    }
    s.splashes.push({ x, y, t0: performance.now() });
    push(s.nodes.values(), x, y, 34);
    s.sim.alpha(0.4);
  };

  const ha = hover && !dragging ? items[hover.id] : null;
  const social = useLive((s) => s.social);
  const hm = hover ? meta[hover.id] : null;
  const shown = pondAssets(items, null, count).length;
  const hd = hover && hover.id === d.id ? USD : d;
  const per = periodOf(period);
  const periodText = per.text;
  const full = CHANGE_FULL[period] * 100;
  const empty = !per.win
    ? "Waiting for the first trades…"
    : !win
      ? winError ? "The day and the week didn't load: trying again each minute" : "Loading…"
      : `No trades in the ${periodText}`;

  return (
    <section ref={section} className={`card pond ${max ? "max" : ""}`}>
      <div className="card-title pond-title">
        <span>The pond</span>
        <div className="pond-ctl">
          <div className="seg" role="group" aria-label="Bubble size">
            <button aria-pressed={prefs.pondSize === "vol"} onClick={() => setPrefs({ pondSize: "vol" })} title={`Bubble area = volume, ${periodText}`}>
              Volume
            </button>
            <button aria-pressed={prefs.pondSize === "move"} onClick={() => setPrefs({ pondSize: "move" })} title="Bubble area = how far the price moved">
              Move
            </button>
          </div>
          <div className="seg" role="group" aria-label="Period">
            {PERIODS.map((k) => (
              <button key={k.key} aria-pressed={period === k.key} onClick={() => setPrefs({ pondPeriod: k.key })} title={`Volume and price change, ${k.text}`}>
                {k.label}
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="How many bubbles">
            {COUNTS.map((k) => (
              <button key={k} aria-pressed={count === k} onClick={() => setPrefs({ pondCount: k })}>
                {k}
              </button>
            ))}
          </div>
          <button className="chip" onClick={() => setMax((v) => !v)} aria-pressed={max} title={max ? "Back to the page (Esc)" : "Fill the window with the pond"}>
            {max ? "✕ Close" : "⤢ Full screen"}
          </button>
        </div>
      </div>
      <div ref={wrap} className="pond-wrap">
        <canvas
          ref={canvas}
          className={dragging ? "grabbing" : hover ? "grab" : ""}
          style={{ height: size.h }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => release(e, false)}
          onPointerCancel={(e) => release(e, true)}
          onPointerLeave={() => !st.current.drag && setHover(null)}
          onClick={onClick}
          aria-label={`Bubble chart of assets by volume in the ${periodText}; the table below lists the last hour's`}
          role="img"
        />
        {shown === 0 && <div className="pond-empty">{empty}</div>}
        {card && items[card.id] && (
          <PondCard
            key={card.id}
            item={items[card.id]}
            period={period}
            moves={movesOf(card.id, card.id === d.id ? USD : d, assets, win)}
            meta={meta[card.id]}
            spark={assets[card.id]?.spark ?? null}
            style={cardStyle(card, size)}
            onClose={() => setCard(null)}
          />
        )}
      </div>
      <div className="pond-legend">
        <span>Size: {prefs.pondSize === "vol" ? `volume, ${periodText}` : `the move, ${periodText}`}</span>
        <span>·</span>
        <span>Ring: price change, {periodText}</span>
        <span className="num">−{full}%</span>
        <span className="ramp" />
        <span className="num">+{full}%</span>
        <span>·</span>
        <span>Rings: trades as they land</span>
        <span className="spacer" />
        <span className="faint">Drag and fling a bubble · click one for its card · tap the water</span>
      </div>
      {hover && ha && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="t">
            {tickerOf(hm, hover.id)} <Unverified m={hm} /> <span className="muted" style={{ fontWeight: 400 }}>{hm?.name}</span>
          </div>
          <TipRow k="Price" v={fmtPx(hd, ha.p)} />
          {movesOf(ha.id, hd, assets, win).map(({ p, c }) => (
            <TipRow key={p.key} k={p.short} v={<Delta c={c} />} />
          ))}
          <TipRow k={`Volume ${per.short}`} v={fmtVal(d, ha.v)} />
          <TipRow k={`Swaps ${per.short}`} v={fmtInt(ha.n)} />
          <TipRow k="Bought / sold" v={`${fmtVal(d, ha.b)} / ${fmtVal(d, ha.s)}`} />
          <TipRow k="Watched by" v={`👁 ${fmtInt(social?.watchers[hover.id] ?? 0)}`} />
          <TipRow k="Likes" v={`♥ ${fmtInt(social?.likes[hover.id] ?? 0)}`} />
          <TipRow k="Priced on a pool with" v={ha.d != null ? `${fmtAmount(ha.d)} ALGO` : "—"} />
          <div className="faint" style={{ marginTop: 6 }}>Click for its card, drag to fling it</div>
        </Tooltip>
      )}
    </section>
  );
}

/** Where the card goes: beside the bubble (the side with room), inside the
 * pond; on a phone, along the bottom. */
function cardStyle(c: { x: number; y: number; r: number }, size: { w: number; h: number }): React.CSSProperties {
  if (size.w < 600) return { left: 8, right: 8, bottom: 8 };
  const gap = c.r + 14;
  const right = c.x + gap, left = c.x - gap - CARD_W;
  const fitsRight = right + CARD_W <= size.w - 8, fitsLeft = left >= 8;
  const x = fitsRight && (!fitsLeft || c.x < size.w / 2) ? right : fitsLeft ? left : clamp(right, 8, size.w - CARD_W - 8);
  const top = clamp(c.y - CARD_H / 2, 8, Math.max(8, size.h - CARD_H - 8));
  return { left: x, top, width: CARD_W };
}

/** The period's closes for a card's line, in the currency: the hour from the
 * feed (a minute apart), the day (5 minutes) and the week (an hour) from the
 * stored candles, asked when the card opens. */
function useCardLine(id: number, period: Period, dd: Denom, spark: (number | null)[] | null): (number | null)[] | null {
  const [got, setGot] = useState<{ key: string; v: number[] } | null>(null);
  const unit = dd.key === "USD" || dd.id == null ? "usd" : dd.id === ALGO ? "algo" : String(dd.id);
  const key = `${id}|${period}|${unit}`;
  useEffect(() => {
    if (period === "1h") return;
    const [iv, step, span] = period === "24h" ? (["5m", 300, 86400] as const) : (["1h", 3600, 7 * 86400] as const);
    const start = Math.floor((Date.now() / 1000 - span) / step) * step;
    const ctl = new AbortController();
    fetch(`${API_URL}/v1/assets/${id}/candles?interval=${iv}&start=${start}&denom=${unit}`, { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { candles?: Candle[] } | null) => j?.candles && setGot({ key, v: j.candles.map((c) => c.c) }))
      .catch(() => {});
    return () => ctl.abort();
  }, [id, period, unit, key]);
  if (period === "1h") return spark ? sparkIn(dd, spark) : null;
  return got?.key === key ? got.v : null;
}

/** A bubble's card: price, its changes, the period's line and numbers, and the way to its page. */
function PondCard({
  item: a,
  period,
  moves,
  meta: m,
  spark,
  style,
  onClose,
}: {
  item: Item;
  period: Period;
  moves: { p: (typeof PERIODS)[number]; c: number | null }[];
  meta: Meta | undefined;
  spark: (number | null)[] | null;
  style: React.CSSProperties;
  onClose: () => void;
}) {
  const id = a.id;
  const focus = usePrefs().focus;
  const d = useDenom();
  const dd = id === d.id ? USD : d;
  const per = periodOf(period);
  const line = useCardLine(id, period, dd, spark);
  const tot = a.b + a.s || 1;
  return (
    <div className="pond-card" style={style} role="dialog" aria-label={`${tickerOf(m, id)}: the coin's card`}>
      <div className="pc-head">
        <AssetIcon meta={m} id={id} size={38} />
        <div className="pc-name">
          <div>
            <b>{tickerOf(m, id)}</b> <Unverified m={m} />
          </div>
          <div className="muted">{m?.name ?? `Asset ${id}`}</div>
        </div>
        <button className="pc-x" onClick={onClose} aria-label="Close the card" title="Close (Esc)">
          ✕
        </button>
      </div>
      <div className="pc-price">
        <span className="num">{fmtPx(dd, a.p)}</span>
        <span className="pc-chg">
          {moves.map(({ p, c }) => (
            <span key={p.key}>
              <Delta c={c} /> <span className="faint">{p.short}</span>
            </span>
          ))}
        </span>
      </div>
      <div className="pc-spark">
        <Sparkline values={line ?? []} width={CARD_W - 30} height={60} />
        <span className="faint">{per.text}</span>
      </div>
      <div className="pc-kv">
        <span className="muted">Volume {per.short}</span>
        <b className="num">{fmtVal(d, a.v)}</b>
        <span className="muted">Swaps {per.short}</span>
        <b className="num">{fmtInt(a.n)}</b>
        <span className="muted">Buys / sells</span>
        <span className="bs" title={`bought ${fmtVal(d, a.b)} · sold ${fmtVal(d, a.s)}`}>
          {a.b > 0 && <i className="b" style={{ width: `${(a.b / tot) * 100}%` }} />}
          {a.s > 0 && <i className="s" style={{ width: `${(a.s / tot) * 100}%` }} />}
        </span>
        <span className="muted">Pool depth</span>
        <b className="num">{a.d != null ? `${fmtAmount(a.d)} ALGO` : "—"}</b>
      </div>
      <div className="pc-social">
        <Watchers asset={id} />
        <LikeButton asset={id} />
      </div>
      <div className="pc-actions">
        <Link prefetch={false} className="btn primary" href={coinHref(id)}>
          Open its page →
        </Link>
        <button
          className="chip"
          aria-pressed={focus === id}
          onClick={() => setPrefs({ focus: focus === id ? null : id })}
          title="Show only its trades in the tape"
        >
          {focus === id ? "Following ✓" : "Follow"}
        </button>
      </div>
    </div>
  );
}

/** Shove every bubble away from (x, y), harder the nearer it is. */
function push(nodes: Iterable<Node>, x: number, y: number, force: number, except?: Node) {
  for (const o of nodes) {
    if (o === except) continue;
    const dx = (o.x ?? 0) - x, dy = (o.y ?? 0) - y;
    const dist = Math.max(20, Math.hypot(dx, dy));
    const f = force / dist;
    o.vx = (o.vx ?? 0) + (dx / dist) * f * 1.5;
    o.vy = (o.vy ?? 0) + (dy / dist) * f * 1.5;
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** The text a bubble shows at its label radius: worked out (and measured,
 * and drawn into its sprite) only when the radius steps or the label or
 * change changes. */
function layout(
  ctx: CanvasRenderingContext2D,
  n: Node,
  label: string,
  ini: string,
  c: number | null,
  avatar: boolean,
  dpr: number,
): Layout {
  const lr = n.lr ?? n.r;
  const pct = lr >= PCT_MIN && c != null ? `${c > 0 ? "▲" : c < 0 ? "▼" : ""} ${fmtPct(c)}` : "";
  const key = `${lr}|${label}|${ini}|${pct}|${avatar}|${dpr}|${facesGen()}`;
  if (n.lay?.key === key) return n.lay;
  let fs = Math.round(clamp(lr * 0.3, 10, 22));
  let ticker = lr >= LABEL_MIN;
  if (ticker) {
    ctx.font = `700 ${fs}px ${faces().sans}`;
    while (ctx.measureText(label).width > lr * 1.5 && fs > 9) {
      fs -= 1;
      ctx.font = `700 ${fs}px ${faces().sans}`;
    }
    ticker = ctx.measureText(label).width <= lr * 1.5;
  }
  const lay: Layout = {
    key,
    fs,
    ps: Math.round(clamp(lr * 0.22, 9, 15)),
    ticker,
    pct: ticker ? pct : "",
    // A bubble without a logo or a ticker still says which asset it is.
    initials: avatar && !ticker && lr >= 7 ? Math.max(7, Math.round(lr * 0.62)) : 0,
    sprite: null,
  };
  lay.sprite = labelSprite(lay, lr, label, ini, dpr);
  n.lay = lay;
  return lay;
}

/** Ticker and change in white (a small bubble without a logo: its
 * initials), drawn once into a canvas of its own. Text drawn straight onto
 * the pond each frame lands on whole pixels (up and down; quarter pixels
 * across), so on a drifting bubble it hopped a pixel back and forth a few
 * times a second and its edges re-shaded every frame: a blink. The sprite
 * is placed like the logo, at the bubble's exact position, and glides. */
function labelSprite(lay: Layout, lr: number, label: string, ini: string, dpr: number): Sprite | null {
  const lines: { text: string; font: string; y: number; size: number }[] = [];
  if (lay.ticker) {
    const ty = lr * (lay.pct ? 0.3 : 0.45);
    lines.push({ text: label, font: `700 ${lay.fs}px ${faces().sans}`, y: ty, size: lay.fs });
    if (lay.pct) lines.push({ text: lay.pct, font: `600 ${lay.ps}px ${faces().sans}`, y: ty + lay.fs * 0.55 + lay.ps * 0.6, size: lay.ps });
  } else if (lay.initials) {
    lines.push({ text: ini, font: `700 ${lay.initials}px ${faces().sans}`, y: 0.5, size: lay.initials });
  }
  if (!lines.length) return null;
  const img = document.createElement("canvas");
  const g = img.getContext("2d");
  if (!g) return null;
  let half = 0;
  for (const l of lines) {
    g.font = l.font;
    half = Math.max(half, g.measureText(l.text).width / 2);
  }
  const last = lines[lines.length - 1];
  const x = -Math.ceil(half + SPRITE_PAD);
  const y = Math.floor(lines[0].y - lines[0].size * 0.75 - SPRITE_PAD);
  const bottom = Math.ceil(last.y + last.size * 0.75 + SPRITE_PAD);
  img.width = Math.ceil(-2 * x * dpr);
  img.height = Math.ceil((bottom - y) * dpr);
  g.setTransform(dpr, 0, 0, dpr, -x * dpr, -y * dpr);
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillStyle = "#ffffff";
  g.shadowColor = "rgba(0,0,0,0.6)";
  g.shadowBlur = 3;
  g.shadowOffsetY = 1;
  for (const l of lines) {
    g.font = l.font;
    g.fillText(l.text, 0, l.y);
  }
  return { img, x, y, w: img.width / dpr, h: img.height / dpr };
}

/** The bubble: its logo filling the disc (or the generated avatar), lit
 * like a sphere, a shade under the text, and its price change as the ring. */
function drawBubble(
  ctx: CanvasRenderingContext2D,
  id: number,
  x: number,
  y: number,
  r: number,
  fill: string,
  glow: number,
  surface: string,
  img: HTMLImageElement | null,
  lay: Layout,
) {
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  if (img) {
    ctx.fillStyle = LOGO_BASE;
  } else {
    const [a, b] = avatarStops(id);
    const g = ctx.createLinearGradient(x - r, y - r, x + r, y + r);
    g.addColorStop(0, a);
    g.addColorStop(1, b);
    ctx.fillStyle = g;
  }
  if (glow > 1) {
    ctx.shadowColor = fill;
    ctx.shadowBlur = glow;
  }
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.save();
  ctx.clip();
  if (img) {
    const z = r * LOGO_ZOOM;
    ctx.drawImage(img, x - z, y - z, 2 * z, 2 * z);
  }
  // Depth: a highlight at the top left, a shadow toward the rim.
  const lit = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.05, x, y, r);
  lit.addColorStop(0, "rgba(255,255,255,0.2)");
  lit.addColorStop(0.45, "rgba(255,255,255,0)");
  lit.addColorStop(0.72, "rgba(0,0,0,0)");
  lit.addColorStop(1, "rgba(0,0,0,0.32)");
  ctx.fillStyle = lit;
  ctx.fillRect(x - r, y - r, 2 * r, 2 * r);
  // Under the text, a shade tinted by the change, so it reads on any logo.
  if (lay.ticker) {
    const dark = shade(fill, -0.62);
    const sh = ctx.createLinearGradient(0, y - r * 0.15, 0, y + r);
    sh.addColorStop(0, rgba(dark, 0));
    sh.addColorStop(0.45, rgba(dark, 0.72));
    sh.addColorStop(1, rgba(dark, 0.86));
    ctx.fillStyle = sh;
    ctx.fillRect(x - r, y - r * 0.15, 2 * r, r * 1.15);
  }
  ctx.restore();
  // The price change, as the ring.
  const w = clamp(r * 0.09, 2, 6);
  ctx.beginPath();
  ctx.arc(x, y, r - w / 2, 0, TAU);
  ctx.strokeStyle = fill;
  ctx.lineWidth = w;
  ctx.stroke();
  // A thin surface line keeps touching bubbles apart.
  ctx.beginPath();
  ctx.arc(x, y, r + 0.75, 0, TAU);
  ctx.strokeStyle = surface;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}

/** The bubble's text on the shade: its sprite, at the bubble's exact
 * (fractional) position, so it moves with the logo under it. */
function drawLabel(ctx: CanvasRenderingContext2D, x: number, y: number, lay: Layout) {
  const s = lay.sprite;
  if (s) ctx.drawImage(s.img, x + s.x, y + s.y, s.w, s.h);
}
