"use client";

import { useState } from "react";
import { fmtVal, useDenom } from "@/lib/denom";
import { clock, fmtInt, TIER_ICON } from "@/lib/format";
import { useLive } from "@/lib/store";
import type { BlockSum } from "@/lib/types";
import { TipRow, Tooltip } from "./Tooltip";

const SLOTS = 90;

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** The last 90 blocks (~4 min), one column each, height = DEX volume. */
export function BlockStrip() {
  const blocks = useLive((s) => s.blocks);
  const d = useDenom();
  const [hover, setHover] = useState<{ b: BlockSum; x: number; y: number } | null>(null);
  const shown = blocks.slice(-SLOTS);
  const max = niceMax(Math.max(0, ...shown.map((b) => b.usd)));
  const newest = shown.length ? shown[shown.length - 1].round : 0;
  const pad = SLOTS - shown.length;
  const minutes = shown.length > 1 ? Math.round((shown[shown.length - 1].ts - shown[0].ts) / 60) : 0;

  return (
    <section className="card">
      <div className="card-title">
        <span>Blocks</span>
        <span className="muted">DEX volume per block · last {minutes || "—"} min</span>
      </div>
      <div className="strip">
        <div className="strip-plot" onMouseLeave={() => setHover(null)}>
          <div className="strip-max">
            <span className="num">{fmtVal(d, max)}</span>
          </div>
          {Array.from({ length: pad }, (_, i) => (
            <div key={`pad${i}`} className="strip-col empty" />
          ))}
          {shown.map((b) => {
            const h = Math.max(2, (b.usd / max) * 100);
            return (
              <div
                key={b.round}
                className={`strip-col ${b.round === newest ? "new" : ""} ${b.swaps ? "" : "empty"}`}
                onMouseMove={(e) => setHover({ b, x: e.clientX, y: e.clientY })}
              >
                {b.top >= 3 && (
                  <span className="mark" style={{ bottom: `calc(${h}% + 3px)` }}>
                    {TIER_ICON[b.top]}
                  </span>
                )}
                <div className="bar" style={{ height: `${h}%` }} />
              </div>
            );
          })}
        </div>
        <div className="strip-axis">
          <span>older</span>
          <span>now</span>
        </div>
      </div>
      {hover && (
        <Tooltip x={hover.x} y={hover.y}>
          <div className="t">Round {fmtInt(hover.b.round)}</div>
          <TipRow k="Time" v={clock(hover.b.ts)} />
          <TipRow k="Volume" v={fmtVal(d, hover.b.usd)} />
          <TipRow k="Swaps" v={fmtInt(hover.b.swaps)} />
          <TipRow k="Transactions" v={fmtInt(hover.b.txns)} />
        </Tooltip>
      )}
    </section>
  );
}
