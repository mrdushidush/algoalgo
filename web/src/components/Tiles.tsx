"use client";

import { useEffect, useRef, useState } from "react";
import { fmtVal, useDenom } from "@/lib/denom";
import { fmtAmount, fmtInt, TIER_ICON } from "@/lib/format";
import { useLive } from "@/lib/store";
import { useTween } from "@/lib/tween";
import { AssetIcon, ticker } from "./AssetIcon";

export function Tile({
  label,
  icon,
  value,
  fmt,
  sub,
  bumpKey,
}: {
  label: string;
  icon: React.ReactNode;
  value: number | null | undefined;
  fmt: (v: number) => string;
  sub?: React.ReactNode;
  bumpKey?: unknown;
}) {
  const prev = useRef(bumpKey);
  const [bump, setBump] = useState(false);
  const shown = useTween(value, 800);
  useEffect(() => {
    if (bumpKey !== undefined && prev.current !== bumpKey) {
      prev.current = bumpKey;
      setBump(true);
      const t = setTimeout(() => setBump(false), 900);
      return () => clearTimeout(t);
    }
  }, [bumpKey]);
  return (
    <div className={`card tile ${bump ? "bump" : ""}`}>
      <span className="tile-icon" aria-hidden>
        {icon}
      </span>
      <span className="label" title={label}>{label}</span>
      <span className="value num">{shown != null ? fmt(shown) : "—"}</span>
      {sub != null && <span className="sub">{sub}</span>}
    </div>
  );
}

const int = (v: number) => fmtInt(Math.round(v));

export function Tiles() {
  const t = useLive((s) => s.totals);
  const meta = useLive((s) => s.meta);
  const d = useDenom();
  const money = (v: number) => fmtVal(d, v);
  const big = t?.biggest;
  let bigSub: React.ReactNode = "—";
  if (big) {
    const amt = big.side === "buy" ? big.out[1] : big.in[1];
    bigSub = (
      <>
        <span className={big.side === "buy" ? "up-glyph" : "down-glyph"}>{big.side === "buy" ? "▲" : "▼"}</span>{" "}
        {big.side === "buy" ? "bought" : "sold"} {fmtAmount(amt)} {ticker(meta, big.base)}
      </>
    );
  }
  return (
    <section className="tiles" aria-label="Last hour">
      <Tile
        label="Volume, last hour"
        icon={d.sym || "F"}
        value={t?.volume}
        fmt={money}
        sub={t ? `${fmtInt(t.swaps)} swaps` : undefined}
      />
      <Tile label="Trades, last hour" icon="⇄" value={t?.trades} fmt={int} sub={t ? `routes and splits count once` : undefined} />
      <Tile
        label="Traders, last hour"
        icon="◉"
        value={t?.traders}
        fmt={int}
        sub={t ? `${fmtInt(t.bots)} of them bots` : undefined}
      />
      <Tile
        label="Arbitrage cycles"
        icon="⚡"
        value={t?.arbs}
        fmt={int}
        sub={t ? `bots made ${fmtVal(d, t.arbUsd)} on them` : undefined}
        bumpKey={t?.arbs}
      />
      <Tile
        label={`${big ? TIER_ICON[big.tier] || "" : ""} Biggest trade, last hour`.trim()}
        icon={big ? <AssetIcon meta={meta[big.base]} id={big.base} size={26} /> : "🐋"}
        value={big?.usd}
        fmt={money}
        sub={bigSub}
        bumpKey={big?.id}
      />
    </section>
  );
}
