"use client";

// A Hyperliquid section's dashboard, in the home page's language:
// - SectionHeart: the section's heartbeat. The same ECG trace as Algorand's
//   (lib/ecg.ts); a beat every 3 seconds, taller for more volume traded in
//   them; single trades blip it, buys up, sells down. The newest windows
//   roll in beside it as the blocks do on the home page.
// - SectionTiles: the section in five numbers.
// - SectionMap: every market as a tile, sized by its 24h volume (or all the
//   same), colored by its 24h move; a tile pings when a big trade hits it.
// - HlTape: the trades as they land, sized like the Algorand tape's.
// All of it from Hyperliquid's public API in the visitor's browser.

import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { fmtUnit } from "@/lib/chart/fmt";
import { amplitude, beatAt, drawEcg, readPal, type EcgBlip, type Pal } from "@/lib/ecg";
import { clock, fmtInt, fmtUsd, TIER_ICON, TIER_NAME } from "@/lib/format";
import { describeCoin, getTick, type HlMarket } from "@/lib/hl/client";
import { TradeFeed, WINDOW_MS, type Fill, type Window } from "@/lib/hl/feed";
import { untilText, usMarket } from "@/lib/hl/hours";
import type { SectionKey } from "@/lib/hl/sections";
import { marketHref } from "@/lib/market";
import { useTween } from "@/lib/tween";
import { TickerIcon } from "./AssetIcon";
import { Delta } from "./Delta";
import { Tile } from "./Tiles";
import { TipRow, Tooltip } from "./Tooltip";

// --- the feed ---

/** A trade feed following these coins while mounted. */
export function useFeed(coins: string[]): TradeFeed {
  const [feed] = useState(() => new TradeFeed());
  const key = coins.join(",");
  useEffect(() => {
    feed.follow(key ? key.split(",") : []);
  }, [feed, key]);
  useEffect(() => () => feed.close(), [feed]);
  return feed;
}

/** Re-renders as the feed changes (at most 4 times a second). */
function useFeedChanges(feed: TradeFeed) {
  const [, setN] = useState(0);
  useEffect(() => feed.onChange(() => setN((x) => x + 1)), [feed]);
}

export const change = (coin: string) => {
  const t = getTick(coin);
  return t?.px != null && t.prev ? t.px / t.prev - 1 : null;
};
const tickerOf = (coin: string) => describeCoin(coin).ticker;
const shortAddr = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const hlTxUrl = (hash: string) => `https://app.hyperliquid.xyz/explorer/tx/${hash}`;

/** Funding as a yearly rate: Hyperliquid's is per hour. */
export function fmtFunding(f: number | undefined): string {
  if (f == null) return "—";
  const y = f * 24 * 365 * 100;
  return `${y > 0 ? "+" : ""}${y.toFixed(Math.abs(y) < 10 ? 1 : 0)}%`;
}

/** Shares or coins: as many digits as the size needs. */
function fmtSize(sz: number): string {
  if (sz >= 1000) return sz.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (sz >= 1) return sz.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return sz.toPrecision(3);
}

// --- the heartbeat ---

const SPEED = 0.09; // px per ms, as Algorand's
const HEIGHT = 132;
const HEAD = 14;
const BLIP_TIER = [0.05, 0.1, 0.17, 0.27, 0.4];

type Beat = Window & { t: number; a: number };

export function SectionHeart({ label, feed, extra }: { label: string; feed: TradeFeed; extra?: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(0);
  const [beat, setBeat] = useState(false);
  const [hover, setHover] = useState<{ b: Beat; x: number; y: number } | null>(null);
  const st = useRef({ beats: [] as Beat[], blips: [] as EcgBlip[], hover: 0 });
  st.current.hover = hover?.b.end ?? 0;
  useFeedChanges(feed);

  // A beat each window, even an empty one (a heart doesn't skip).
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = feed.onWindow((win) => {
      const s = st.current;
      const ref = Math.max(20_000, ...feed.windows.slice(-40).map((x) => x.usd));
      s.beats.push({ ...win, t: performance.now(), a: amplitude(win.usd, ref) });
      if (document.hidden) return;
      setBeat(true);
      clearTimeout(t);
      t = setTimeout(() => setBeat(false), 650);
    });
    return () => {
      off();
      clearTimeout(t);
    };
  }, [feed]);

  // Trades blip the line.
  useEffect(
    () =>
      feed.onFill((f) => {
        if (document.hidden) return;
        const s = st.current;
        s.blips.push({ t: performance.now(), a: BLIP_TIER[f.tier] * (f.buy ? 1 : -1) });
        if (s.blips.length > 400) s.blips.splice(0, s.blips.length - 400);
      }),
    [feed],
  );

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const c = canvas.current;
    if (!c || !w) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(w * dpr);
    c.height = Math.round(HEIGHT * dpr);
    const s = st.current;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let pal: Pal | null = null;
    let theme: string | undefined;
    let raf = 0;
    let lastDraw = 0;
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (reduced && now - lastDraw < 1000) return;
      lastDraw = now;
      const th = document.documentElement.dataset.theme;
      if (!pal || th !== theme) {
        theme = th;
        pal = readPal();
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawEcg(ctx, {
        w, H: HEIGHT, now, speed: SPEED, head: HEAD, beats: s.beats, blips: s.blips, pal,
        under: (b) => clock(b.end / 1000),
        top: (b) => (b.n ? `${b.top >= 2 ? `${TIER_ICON[b.top]} ` : ""}${fmtUsd(b.usd)} · ${fmtInt(b.n)} trade${b.n === 1 ? "" : "s"}` : "no trades"),
        hovered: (b) => b.end === s.hover,
      });
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [w]);

  const minute = feed.last(60_000);
  const span = Math.min(60, feed.windows.length * (WINDOW_MS / 1000)) || 1;
  const perMin = useTween(feed.windows.length ? (minute.usd * 60) / span : null);
  const tps = useTween(feed.windows.length ? minute.n / span : null);
  const buys = minute.usd ? minute.buyUsd / minute.usd : null;
  const newest = feed.windows.slice(-6).reverse();
  const maxUsd = Math.max(10_000, ...feed.windows.slice(-40).map((x) => x.usd));

  return (
    <section className="card heart" aria-label={`${label} heartbeat`}>
      <div className="heart-stats">
        <h1 className="heart-title">
          <span className={`heart-icon ${beat ? "beat" : ""}`} aria-hidden>
            ♥
          </span>
          {label} heartbeat
        </h1>
        <div className="bpm" title="Traded on Hyperliquid in this section over the last minute">
          <b className="num">{perMin != null ? fmtUsd(perMin) : "—"}</b>
          <span>a minute</span>
        </div>
        <div className="heart-kv">
          <span>Trades</span>
          <b className="num">{tps != null ? `${tps.toFixed(1)} / s` : "—"}</b>
        </div>
        <div className="heart-kv" title="The share of the last minute's volume that was bought (the taker bought)">
          <span>Bought</span>
          <b className="num">{buys != null ? `${Math.round(buys * 100)}%` : "—"}</b>
        </div>
        {extra}
      </div>
      <div className="heart-ecg" ref={wrap}>
        <canvas
          ref={canvas}
          style={{ height: HEIGHT }}
          onMouseMove={(e) => {
            const x = e.clientX - canvas.current!.getBoundingClientRect().left;
            const b = beatAt(st.current.beats, x, w, HEAD, SPEED, performance.now());
            setHover(b ? { b, x: e.clientX, y: e.clientY } : null);
          }}
          onMouseLeave={() => setHover(null)}
          role="img"
          aria-label={`${label} heartbeat: one beat every 3 seconds, taller for more volume traded; trades blip it, buys up and sells down`}
        />
        <div className="heart-legend">
          <span>beat = 3 s of trading, taller = more volume</span>
          <span>blips: trades, ▲ buys up, ▼ sells down</span>
        </div>
        {!feed.windows.length && <div className="heart-flat">listening…</div>}
      </div>
      <div className="train" aria-label="The last few beats">
        <div className="train-track" key={newest[0]?.end ?? 0}>
          {newest.map((b, i) => (
            <div
              key={b.end}
              className={`cube ${i === 0 ? "fresh" : ""} ${b.n ? "" : "idle"}`}
              title={`${clock(b.end / 1000)} · ${fmtInt(b.n)} trades · ${fmtUsd(b.usd)}`}
            >
              <div className="cube-fill" style={{ height: `${Math.min(100, 8 + (b.usd / maxUsd) * 92)}%` }} />
              <span className="cube-round num">{clock(b.end / 1000)}</span>
              {b.n ? <span className="cube-usd num">{fmtUsd(b.usd)}</span> : <span className="cube-usd quiet-block">no trades</span>}
              <span className="cube-sub num">
                {b.n ? `${fmtInt(b.n)} trade${b.n === 1 ? "" : "s"}` : ""}
                {b.biggest && (
                  <>
                    <br />
                    top: {tickerOf(b.biggest.coin)}
                  </>
                )}
              </span>
              {b.top >= 3 && <span className="cube-tier">{TIER_ICON[b.top]}</span>}
            </div>
          ))}
        </div>
      </div>
      {hover && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="t">{clock(hover.b.end / 1000)}, 3 seconds</div>
          <TipRow k="Volume" v={fmtUsd(hover.b.usd)} />
          <TipRow k="Trades" v={fmtInt(hover.b.n)} />
          <TipRow k="Bought" v={hover.b.usd ? `${Math.round((hover.b.buyUsd / hover.b.usd) * 100)}%` : "—"} />
          {hover.b.biggest && <TipRow k="Biggest" v={`${tickerOf(hover.b.biggest.coin)} ${fmtUsd(hover.b.biggest.usd)}`} />}
        </Tooltip>
      )}
    </section>
  );
}

// --- the tiles ---

function InfoTile({ label, icon, value, sub }: { label: string; icon: ReactNode; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="card tile">
      <span className="tile-icon" aria-hidden>
        {icon}
      </span>
      <span className="label">{label}</span>
      <span className="value">{value}</span>
      {sub != null && <span className="sub">{sub}</span>}
    </div>
  );
}

function MoverTile({ label, m }: { label: string; m: HlMarket | null }) {
  const c = m ? change(m.coin) : null;
  return (
    <InfoTile
      label={label}
      icon={m ? <TickerIcon ticker={m.ticker} size={26} /> : "↕"}
      value={
        m ? (
          <span className="mk-mover">
            {m.ticker} <Delta c={c} digits={2} />
          </span>
        ) : (
          "—"
        )
      }
      sub={m ? `${m.name !== m.ticker ? `${m.name} · ` : ""}${fmtUnit("usd", getTick(m.coin)?.px)}` : undefined}
    />
  );
}

/** The US stock market's session, and when it opens or closes. The page is
 *  prerendered at build time, so the clock starts only once mounted: a time
 *  in the first render would differ from the build's (React #418). */
function MarketClock() {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (now == null) return <InfoTile label="US stock market" icon="🔔" value="—" sub="…" />;
  const m = usMarket(now);
  const when = new Date(m.at).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });
  return (
    <InfoTile
      label="US stock market"
      icon={m.open ? "🔔" : "🌙"}
      value={<span className={m.open ? "up-glyph" : "faint"}>{m.open ? "Open" : "Closed"}</span>}
      sub={m.open ? `closes in ${untilText(m.at - now)}${m.early ? " (early)" : ""}` : `opens ${when} ET, in ${untilText(m.at - now)}`}
    />
  );
}

export function SectionTiles({ section, markets }: { section: SectionKey; markets: HlMarket[] }) {
  let vol = 0, oi = 0, up = 0, down = 0;
  let best: HlMarket | null = null, worst: HlMarket | null = null, bestC = -Infinity, worstC = Infinity;
  for (const m of markets) {
    const t = getTick(m.coin);
    vol += t?.vol || m.vol;
    oi += t?.oi ?? 0;
    const c = change(m.coin);
    if (c == null) continue;
    if (c > 0) up++;
    else if (c < 0) down++;
    if (c > bestC) [bestC, best] = [c, m];
    if (c < worstC) [worstC, worst] = [c, m];
  }
  const tot = up + down || 1;
  const gold = getTick("xyz:GOLD")?.px, silver = getTick("xyz:SILVER")?.px;
  return (
    <section className="tiles" aria-label="The section in numbers">
      {section === "stonks" && <MarketClock />}
      <Tile label="Volume, 24h" icon="$" value={vol || null} fmt={fmtUsd} sub={`${markets.length} markets on Hyperliquid`} />
      <Tile label="Open interest" icon="◎" value={oi || null} fmt={fmtUsd} sub="open positions, both sides" />
      {section !== "metals" && (
        <InfoTile
          label="Up / down, 24h"
          icon="⇅"
          value={
            <>
              <span className="up-glyph">{up}</span> <span className="faint">/</span> <span className="down-glyph">{down}</span>
            </>
          }
          sub={
            <span className="bs mk-breadth" aria-label={`${up} up, ${down} down`}>
              {up > 0 && <i className="b" style={{ width: `${(up / tot) * 100}%` }} />}
              {down > 0 && <i className="s" style={{ width: `${(down / tot) * 100}%` }} />}
            </span>
          }
        />
      )}
      {section === "metals" && (
        <Tile
          label="Gold / silver ratio"
          icon="⚖"
          value={gold && silver ? gold / silver : null}
          fmt={(v) => v.toFixed(1)}
          sub="ounces of silver for one of gold"
        />
      )}
      {/* On a day everything moved one way, the other tile shows the least of it. */}
      <MoverTile label={bestC > 0 ? "Top gainer, 24h" : "Strongest, 24h"} m={best} />
      {section !== "stonks" && <MoverTile label={worstC < 0 ? "Top loser, 24h" : "Weakest, 24h"} m={markets.length > 1 ? worst : null} />}
    </section>
  );
}

// --- the map ---

type Rect = { x: number; y: number; w: number; h: number };

/** Squarified treemap (Bruls, Huizing, van Wijk): areas in proportion to
 * the values (sorted biggest first), rows laid along the shorter side. */
function squarify(values: number[], w: number, h: number): Rect[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (!total) return [];
  const areas = values.map((v) => (v / total) * w * h);
  const out: Rect[] = [];
  let x = 0, y = 0, rw = w, rh = h, i = 0;
  const worst = (sum: number, max: number, min: number, side: number) => Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  while (i < areas.length) {
    const side = Math.min(rw, rh);
    let j = i + 1, sum = areas[i], max = areas[i], min = areas[i];
    let ratio = worst(sum, max, min, side);
    while (j < areas.length) {
      const a = areas[j];
      const r = worst(sum + a, Math.max(max, a), Math.min(min, a), side);
      if (r > ratio) break;
      sum += a;
      max = Math.max(max, a);
      min = Math.min(min, a);
      ratio = r;
      j++;
    }
    if (rw >= rh) {
      const cw = sum / rh;
      let cy = y;
      for (let k = i; k < j; k++) {
        const hh = areas[k] / cw;
        out.push({ x, y: cy, w: cw, h: hh });
        cy += hh;
      }
      x += cw;
      rw -= cw;
    } else {
      const ch = sum / rw;
      let cx = x;
      for (let k = i; k < j; k++) {
        const ww = areas[k] / ch;
        out.push({ x: cx, y, w: ww, h: ch });
        cx += ww;
      }
      y += ch;
      rh -= ch;
    }
    i = j;
  }
  return out;
}

const STEPS = [0.01, 0.02, 0.03, 0.05, 0.1, 0.2];

/** The move that gets the strongest color: a round step at about the 80th
 * percentile of today's moves, so a calm day and a wild one both show. */
function fullScale(moves: number[]): number {
  const a = moves.map(Math.abs).sort((x, y) => x - y);
  const p80 = a.length ? a[Math.floor(a.length * 0.8)] : 0;
  return STEPS.find((s) => s >= p80) ?? STEPS[STEPS.length - 1];
}

/** A move's color: the up or down hue mixed into the surface by its size,
 * the surface itself at no move (diverging, neutral midpoint). */
function moveColor(c: number | null, full: number): string {
  if (c == null) return "var(--surface-2)";
  const k = Math.min(1, Math.abs(c) / full);
  return `color-mix(in srgb, var(${c >= 0 ? "--up" : "--down"}) ${Math.round(k * 62)}%, var(--surface-2))`;
}
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function SectionMap({ markets, feed, pingTier }: { markets: HlMarket[]; feed: TradeFeed; pingTier: number }) {
  const router = useRouter();
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [mode, setMode] = useState<"vol" | "equal">("vol");
  const [hover, setHover] = useState<{ m: HlMarket; x: number; y: number } | null>(null);
  const tiles = useRef(new Map<string, HTMLElement>());

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  // A big trade pings its tile: a ring in its side's color.
  useEffect(
    () =>
      feed.onFill((f) => {
        if (f.tier < pingTier || document.hidden) return;
        const el = tiles.current.get(f.coin);
        if (!el) return;
        const cls = f.buy ? "ping-up" : "ping-down";
        el.classList.remove("ping-up", "ping-down");
        void el.offsetWidth; // restart the animation
        el.classList.add(cls);
      }),
    [feed, pingTier],
  );

  // By volume, areas go with its square root: linear, Bitcoin alone takes
  // two thirds of the crypto map and most tiles are too small to read.
  const items = useMemo(() => {
    const v = (m: HlMarket) => (mode === "equal" ? 1 : Math.sqrt(getTick(m.coin)?.vol || m.vol));
    return markets.filter((m) => v(m) > 0).sort((a, b) => v(b) - v(a)).map((m) => ({ m, v: v(m) }));
    // Sizes follow volume as it was when the list (or the mode) changed:
    // tiles don't shuffle under the pointer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markets, mode]);
  const rects = useMemo(() => squarify(items.map((x) => x.v), size.w, size.h), [items, size]);
  const full = fullScale(items.map((x) => change(x.m.coin)).filter((c): c is number => c != null));

  return (
    <section className="card mk-map">
      <div className="card-title">
        <span>The map</span>
        <div className="seg" role="group" aria-label="Tile size">
          <button aria-pressed={mode === "vol"} onClick={() => setMode("vol")}>
            By volume
          </button>
          <button aria-pressed={mode === "equal"} onClick={() => setMode("equal")}>
            All equal
          </button>
        </div>
      </div>
      <div className="mk-map-box" ref={box} onMouseLeave={() => setHover(null)}>
        {rects.map((r, i) => {
          const m = items[i].m;
          const c = change(m.coin);
          const big = r.w > 120 && r.h > 70;
          const fits = r.w > 38 && r.h > 24;
          const fs = Math.max(10, Math.min(34, Math.sqrt(r.w * r.h) / 6));
          return (
            <button
              key={m.key}
              ref={(el) => {
                if (el) tiles.current.set(m.coin, el);
                else tiles.current.delete(m.coin);
              }}
              className="mk-tile"
              style={{ left: r.x + 1, top: r.y + 1, width: Math.max(0, r.w - 2), height: Math.max(0, r.h - 2), background: moveColor(c, full) }}
              onClick={() => router.push(marketHref(m.key))}
              onMouseMove={(e) => setHover({ m, x: e.clientX, y: e.clientY })}
              aria-label={`${m.name}: ${c == null ? "" : `${(c * 100).toFixed(2)}% in 24 hours`}`}
            >
              {fits && (
                <>
                  <b style={{ fontSize: fs }}>{m.ticker}</b>
                  {r.h > 40 && <span style={{ fontSize: Math.max(10, fs * 0.62) }}>{c == null ? "" : `${c > 0 ? "+" : ""}${(c * 100).toFixed(2)}%`}</span>}
                  {big && <span className="mk-tile-px">{fmtUnit("usd", getTick(m.coin)?.px)}</span>}
                </>
              )}
            </button>
          );
        })}
      </div>
      <div className="pond-legend">
        <span>Size: {mode === "vol" ? "24h volume (square root)" : "all the same"}</span>
        <span className="mk-scale" aria-label={`Color: 24h change, from −${pct(full)} or less to +${pct(full)} or more`}>
          <span>−{pct(full)}</span>
          <i />
          <span>0</span>
          <i className="up" />
          <span>+{pct(full)}</span>
        </span>
        <span className="spacer" />
        <span className="faint">a ring = a big trade as it lands</span>
      </div>
      {hover && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="t">
            <TickerIcon ticker={hover.m.ticker} size={18} /> {hover.m.ticker}
            {hover.m.name !== hover.m.ticker && <span className="faint">{hover.m.name}</span>}
          </div>
          <TipRow k="Price" v={fmtUnit("usd", getTick(hover.m.coin)?.px)} />
          <TipRow k="24h" v={<Delta c={change(hover.m.coin)} digits={2} />} />
          <TipRow k="Volume, 24h" v={fmtUsd(getTick(hover.m.coin)?.vol || hover.m.vol)} />
          <TipRow k="Open interest" v={fmtUsd(getTick(hover.m.coin)?.oi)} />
          <TipRow k="Funding, yearly" v={fmtFunding(getTick(hover.m.coin)?.funding)} />
        </Tooltip>
      )}
    </section>
  );
}

// --- the tape ---

/** The size filters: crypto's trades run bigger. */
export const TAPE_MINS = { big: [0, 10_000, 100_000, 500_000], small: [0, 1_000, 10_000, 100_000] };
const minLabel = (v: number) => (v === 0 ? "All" : v >= 500_000 ? "🐋 ≥ $500k" : `≥ $${v / 1000}k`);

export function HlTape({
  feed,
  title,
  mins = TAPE_MINS.big,
  min: start = mins[1],
  one = false,
}: {
  feed: TradeFeed;
  title: string;
  mins?: number[];
  min?: number;
  one?: boolean;
}) {
  const [min, setMin] = useState(start);
  useFeedChanges(feed);
  const rows = feed.recent.filter((f) => f.usd >= min).slice(0, 80);
  return (
    <section className="card tape mk-tape">
      <div className="card-title">
        <span>{title}</span>
        <div className="seg" role="group" aria-label="Minimum size">
          {mins.map((v) => (
            <button key={v} aria-pressed={min === v} onClick={() => setMin(v)}>
              {minLabel(v)}
            </button>
          ))}
        </div>
      </div>
      <div className="tape-list">
        {rows.map((f) => (
          <TapeRow key={f.key} f={f} one={one} />
        ))}
        {!rows.length && <div className="tape-empty">{feed.recent.length ? "No trade that big yet. It comes in as it happens." : "Waiting for the first trades…"}</div>}
      </div>
    </section>
  );
}

function TapeRow({ f, one }: { f: Fill; one: boolean }) {
  const m = describeCoin(f.coin);
  const cls = ["trade", f.buy ? "buy" : "sell", f.tier >= 3 ? "big" : "", f.tier >= 4 ? "whale" : ""].join(" ");
  return (
    <a className={cls} href={hlTxUrl(f.hash)} target="_blank" rel="noreferrer" title="Open it in Hyperliquid's explorer">
      <span className="time num">{clock(f.time / 1000)}</span>
      <span className="what">
        <span className="side">
          <span className={f.buy ? "up-glyph" : "down-glyph"}>{f.buy ? "▲" : "▼"}</span> {f.buy ? "BUY" : "SELL"}
        </span>
        {!one && <TickerIcon ticker={m.ticker} size={18} />}
        <span className="amt num">
          {fmtSize(f.sz)} {m.ticker}
        </span>
        {f.n > 1 && <span className="times">×{f.n}</span>}
        {TIER_ICON[f.tier] && (
          <span title={TIER_NAME[f.tier]} aria-label={TIER_NAME[f.tier]}>
            {TIER_ICON[f.tier]}
          </span>
        )}
      </span>
      <span className="usd num">{fmtUsd(f.usd)}</span>
      <span className="route">
        at {fmtUnit("usd", f.px)}
        {!one && m.name !== m.ticker ? ` · ${m.name}` : ""}
      </span>
      <span className="who" title="The taker: the account whose order took the other side">
        {shortAddr(f.taker)}
      </span>
    </a>
  );
}
