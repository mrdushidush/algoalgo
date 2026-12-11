"use client";

// The heartbeat: Algorand's blocks as an ECG trace. Every block is a beat
// (~21 a minute) whose height grows with the block's DEX volume (log scale),
// so an empty block still beats. Trades blip the line as they spill out of
// their block: buys up, sells down, bigger trades taller. Beside it: the
// pulse (blocks a minute, block time, transactions a second) and the newest
// blocks rolling in.

import { useEffect, useRef, useState } from "react";
import { currentDenom, fmtVal, useDenom } from "@/lib/denom";
import { clock, fmtInt, TIER_ICON } from "@/lib/format";
import { getPrefs } from "@/lib/prefs";
import { live, useLive } from "@/lib/store";
import { amplitude, beatAt, drawEcg, readPal, type EcgBlip, type Pal } from "@/lib/ecg";
import { useTween } from "@/lib/tween";
import type { BlockSum } from "@/lib/types";
import { TipRow, Tooltip } from "./Tooltip";

const SPEED = 0.09; // px per ms: 90 px a second
const HEIGHT = 132;
const HEAD = 14; // px between the newest point and the right edge
const PULSE_BLOCKS = 30;

type Beat = BlockSum & { t: number; a: number };
const BLIP_TIER = [0.07, 0.11, 0.17, 0.27, 0.4];

function pulse(blocks: BlockSum[]) {
  const b = blocks.slice(-PULSE_BLOCKS);
  if (b.length < 3) return null;
  const span = b[b.length - 1].ts - b[0].ts;
  if (span <= 0) return null;
  const txns = b.slice(1).reduce((s, x) => s + x.txns, 0);
  return { bpm: (60 * (b.length - 1)) / span, blockTime: span / (b.length - 1), tps: txns / span };
}

export function Heartbeat() {
  const blocks = useLive((s) => s.blocks);
  const status = useLive((s) => s.status);
  const round = useLive((s) => s.round);
  const d = useDenom();
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(0);
  const [hover, setHover] = useState<{ b: Beat; x: number; y: number } | null>(null);
  const [beat, setBeat] = useState(false);
  const st = useRef({ beats: [] as Beat[], blips: [] as EcgBlip[], last: 0, ref: 1000, hover: 0 });
  st.current.hover = hover?.b.round ?? 0;

  // Beats: the snapshot's blocks placed at their chain times, then each new
  // block at the moment it arrived.
  useEffect(() => {
    const s = st.current;
    if (!blocks.length) return;
    s.ref = Math.max(1000, ...blocks.slice(-90).map((b) => b.usd));
    const newest = blocks[blocks.length - 1];
    const fresh = blocks.filter((b) => b.round > s.last);
    if (!s.last || fresh.length > 3) {
      const at = live.state.lastBlockAt || performance.now();
      s.beats = blocks.slice(-24).map((b) => ({ ...b, t: at - (newest.ts - b.ts) * 1000, a: amplitude(b.usd, s.ref) }));
    } else {
      const at = live.state.lastBlockAt || performance.now();
      for (const b of fresh) s.beats.push({ ...b, t: at, a: amplitude(b.usd, s.ref) });
    }
    s.last = newest.round;
  }, [blocks]);

  // The heart icon beats with the chain.
  useEffect(() => {
    if (!round) return;
    setBeat(true);
    const t = setTimeout(() => setBeat(false), 650);
    return () => clearTimeout(t);
  }, [round]);

  // Trades blip the line.
  useEffect(() => {
    return live.onTrade((t, isLive) => {
      if (!isLive || document.hidden) return;
      if (getPrefs().hideBots && t.bot) return;
      const s = st.current;
      const a = BLIP_TIER[Math.max(0, Math.min(4, t.tier))] * (t.side === "sell" ? -1 : 1);
      s.blips.push({ t: performance.now(), a });
      if (s.blips.length > 400) s.blips.splice(0, s.blips.length - 400);
    });
  }, []);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  // The trace.
  useEffect(() => {
    const c = canvas.current;
    if (!c || !w) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const H = HEIGHT;
    c.width = Math.round(w * dpr);
    c.height = Math.round(H * dpr);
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
        w, H, now, speed: SPEED, head: HEAD, beats: s.beats, blips: s.blips, pal,
        under: (b) => fmtInt(b.round),
        top: (b) => `${b.top >= 3 ? `${TIER_ICON[b.top]} ` : ""}${b.swaps ? `${fmtVal(currentDenom(), b.usd)} · ${fmtInt(b.swaps)} swap${b.swaps === 1 ? "" : "s"}` : "no swaps"}`,
        hovered: (b) => b.round === s.hover,
      });
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [w]);

  const onMove = (e: React.MouseEvent) => {
    const rect = canvas.current!.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const best = beatAt(st.current.beats, x, w, HEAD, SPEED, performance.now());
    setHover(best ? { b: best, x: e.clientX, y: e.clientY } : null);
  };

  const pl = pulse(blocks);
  const bpm = useTween(pl?.bpm ?? null);
  const bt = useTween(pl?.blockTime ?? null);
  const tps = useTween(pl?.tps ?? null);
  const newest = blocks.slice(-6).reverse();
  const maxTx = Math.max(40, ...blocks.slice(-90).map((b) => b.txns));

  return (
    <section className="card heart" aria-label="Algorand heartbeat">
      <div className="heart-stats">
        <div className="heart-title">
          <span className={`heart-icon ${beat ? "beat" : ""}`} aria-hidden>
            ♥
          </span>
          Algorand heartbeat
        </div>
        <div className="bpm">
          <b className="num">{bpm != null ? bpm.toFixed(1) : "—"}</b>
          <span>blocks / min</span>
        </div>
        <div className="heart-kv">
          <span>Block time</span>
          <b className="num">{bt != null ? `${bt.toFixed(2)} s` : "—"}</b>
        </div>
        <div className="heart-kv" title={`Top-level transactions over the last ${PULSE_BLOCKS} blocks`}>
          <span>Transactions</span>
          <b className="num">{tps != null ? `${tps.toFixed(1)} / s` : "—"}</b>
        </div>
      </div>
      <div className="heart-ecg" ref={wrap}>
        <canvas
          ref={canvas}
          style={{ height: HEIGHT }}
          onMouseMove={onMove}
          onMouseLeave={() => setHover(null)}
          role="img"
          aria-label="Heartbeat trace: one beat per block, taller for more DEX volume; trades blip it, buys up and sells down"
        />
        <div className="heart-legend">
          <span>beat = a block, taller = more DEX volume</span>
          <span>blips: trades, ▲ buys up, ▼ sells down</span>
        </div>
        {status !== "live" && status !== "warming" && <div className="heart-flat">no signal</div>}
      </div>
      <div className="train" aria-label="Newest blocks">
        <div className="train-track" key={newest[0]?.round ?? 0}>
          {newest.map((b, i) => (
            <div
              key={b.round}
              className={`cube ${i === 0 ? "fresh" : ""} ${b.swaps ? "" : "idle"}`}
              title={`Round ${fmtInt(b.round)} · ${clock(b.ts)} · ${fmtInt(b.txns)} txns · ${fmtInt(b.swaps)} swaps · ${fmtVal(d, b.usd)}`}
            >
              <div className="cube-fill" style={{ height: `${Math.min(100, 8 + (b.txns / maxTx) * 92)}%` }} />
              <span className="cube-round num">{fmtInt(b.round).slice(-6)}</span>
              {b.swaps ? (
                <span className="cube-usd num">{fmtVal(d, b.usd)}</span>
              ) : (
                <span className="cube-usd quiet-block">no swaps</span>
              )}
              <span className="cube-sub num">
                {b.swaps ? (
                  <>
                    {fmtInt(b.swaps)} swap{b.swaps === 1 ? "" : "s"}
                    <br />
                  </>
                ) : null}
                {fmtInt(b.txns)} txns
              </span>
              {b.top >= 3 && <span className="cube-tier">{TIER_ICON[b.top]}</span>}
            </div>
          ))}
        </div>
      </div>
      {hover && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="t">Round {fmtInt(hover.b.round)}</div>
          <TipRow k="Time" v={clock(hover.b.ts)} />
          <TipRow k="DEX volume" v={fmtVal(d, hover.b.usd)} />
          <TipRow k="Swaps" v={fmtInt(hover.b.swaps)} />
          <TipRow k="Transactions" v={fmtInt(hover.b.txns)} />
        </Tooltip>
      )}
    </section>
  );
}
