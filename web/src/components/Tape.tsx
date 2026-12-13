"use client";

// The live tape: newest trade on top, sliding in as the block spills.
// Side is a word and a glyph (▲ BUY / ▼ SELL / ⚡ ARB) plus the colored
// edge; size tiers get an animal; sharks and whales get a wash; bots are
// dimmed, or hidden with the switch. Chain events (big transfers, Folks
// liquidations, xALGO stakes) run in the same tape, in chain order, so the
// page has something to show between swaps.

import { memo, type ReactNode, useEffect, useState } from "react";
import { fmtVal, useDenom, type Denom } from "@/lib/denom";
import { clock, fmtAmount, loraAccount, loraGroup, TIER_ICON, TIER_NAME, tickerOf } from "@/lib/format";
import { usePrefs } from "@/lib/prefs";
import { viaText } from "@/lib/routers";
import { useLive } from "@/lib/store";
import type { ChainEvent, Meta, Trade } from "@/lib/types";
import { Addr } from "./Addr";
import { AssetIcon, PairIcon, PathIcons, ticker } from "./AssetIcon";

const SHOWN = 120;

const Row = memo(function Row({ t, meta, d }: { t: Trade; meta: Record<number, Meta>; d: Denom }) {
  const arb = t.side === "arb";
  const baseAmt = t.base === t.out[0] ? t.out[1] : t.in[1];
  const quoteAmt = t.base === t.out[0] ? t.in[1] : t.out[1];
  const cls = [
    "trade",
    t.side,
    t.tier >= 3 ? "big" : "",
    t.tier >= 4 ? "whale" : "",
    t.bot ? "botrow" : "",
  ].join(" ");
  const route = t.path.map((a) => ticker(meta, a)).join(" → ");
  return (
    <a className={cls} href={loraGroup(t.r, t.group)} target="_blank" rel="noreferrer" title="Open the group on Lora">
      <span className="time num">{clock(t.ts)}</span>
      <span className="what">
        {arb ? (
          <>
            <span className="side">
              <span className="arb-glyph">⚡</span> ARB
            </span>
            <PathIcons meta={meta} path={t.path} size={16} />
            <span className="amt num">
              {(t.profit ?? 0) >= 0 ? "+" : ""}
              {fmtAmount(t.profit ?? 0)} {ticker(meta, t.base)}
            </span>
          </>
        ) : (
          <>
            <span className="side">
              <span className={t.side === "buy" ? "up-glyph" : "down-glyph"}>{t.side === "buy" ? "▲" : "▼"}</span>{" "}
              {t.side === "buy" ? "BUY" : "SELL"}
            </span>
            <PairIcon meta={meta} base={t.base} quote={t.quote} size={18} />
            <span className="amt num">
              {fmtAmount(baseAmt)} {ticker(meta, t.base)}
            </span>
          </>
        )}
        {t.n > 1 && <span className="times">×{t.n}</span>}
        {TIER_ICON[t.tier] && (
          <span title={TIER_NAME[t.tier]} aria-label={TIER_NAME[t.tier]}>
            {TIER_ICON[t.tier]}
          </span>
        )}
      </span>
      <span className="usd num">{arb ? (t.profitUsd != null ? fmtVal(d, t.profitUsd) : "") : fmtVal(d, t.usd)}</span>
      <span className="route">
        {arb ? route : `for ${fmtAmount(quoteAmt)} ${ticker(meta, t.quote)}`}
        {!arb && t.path.length > 2 && <span className="faint"> · via {t.path.slice(1, -1).map((a) => ticker(meta, a)).join(", ")}</span>}
        {" · "}
        {t.venues.join(" + ")}
        {t.via != null && <span className="faint">{viaText(t.via)}</span>}
      </span>
      <span className="who">
        <span
          onClick={(e) => {
            e.preventDefault();
            window.open(loraAccount(t.trader), "_blank", "noreferrer");
          }}
        >
          <Addr a={t.trader} />
        </span>{" "}
        {t.bot && <span className="tag">BOT</span>}
      </span>
    </a>
  );
});

const EVENT_SIDE: Record<ChainEvent["kind"], [string, string]> = {
  transfer: ["↗", "SENT"],
  liquidation: ["🔨", "LIQUIDATION"],
  mint: ["＋", "STAKE"],
  burn: ["－", "UNSTAKE"],
  donation: ["💚", "DONATION"],
};

const EventRow = memo(function EventRow({ e, meta, d }: { e: ChainEvent; meta: Record<number, Meta>; d: Denom }) {
  const [glyph, word] = EVENT_SIDE[e.kind] ?? ["•", String(e.kind).toUpperCase().slice(0, 12)];
  const cls = ["trade", "event", `ev-${e.kind}`, e.tier >= 4 ? "whale" : "", e.bot ? "botrow" : ""].join(" ");
  let route: ReactNode;
  if (e.kind === "liquidation") {
    route = (
      <>
        Folks Finance · {e.loan} loan{e.escrow ? <> <Addr a={e.escrow} /></> : ""}
        {e.via != null && <span className="faint"> · via app {e.via}</span>}
      </>
    );
  } else if (e.kind === "transfer") {
    route = <>to <Addr a={e.to} /></>;
  } else if (e.kind === "donation") {
    route = <>to this page · thank you!</>;
  } else {
    route = <>Folks xALGO {e.kind === "mint" ? "(ALGO in)" : "(xALGO back)"}</>;
  }
  return (
    <a className={cls} href={loraGroup(e.r, e.group)} target="_blank" rel="noreferrer" title="Open it on Lora">
      <span className="time num">{clock(e.ts)}</span>
      <span className="what">
        <span className="side">
          <span className="ev-glyph">{glyph}</span> {word}
        </span>
        {e.kind !== "liquidation" && (
          <>
            <AssetIcon meta={meta[e.asset]} id={e.asset} size={18} />
            <span className="amt num">
              {fmtAmount(e.amount)} {ticker(meta, e.asset)}
            </span>
          </>
        )}
        {TIER_ICON[e.tier] && (
          <span title={TIER_NAME[e.tier]} aria-label={TIER_NAME[e.tier]}>
            {TIER_ICON[e.tier]}
          </span>
        )}
      </span>
      <span className="usd num">{e.usd != null ? fmtVal(d, e.usd) : ""}</span>
      <span className="route">{route}</span>
      <span className="who">
        <span
          onClick={(ev) => {
            ev.preventDefault();
            window.open(loraAccount(e.actor), "_blank", "noreferrer");
          }}
        >
          <Addr a={e.actor} />
        </span>{" "}
        {e.bot && <span className="tag">BOT</span>}
      </span>
    </a>
  );
});

type Item = { trade?: Trade; event?: ChainEvent; id: number; ts: number };

/** Trades and events, both newest first, merged newest first. */
function merge(trades: Trade[], events: ChainEvent[]): Item[] {
  const out: Item[] = [];
  let i = 0;
  let j = 0;
  while (i < trades.length || j < events.length) {
    const t = trades[i];
    const e = events[j];
    if (t && (!e || t.id >= e.id)) {
      out.push({ trade: t, id: t.id, ts: t.ts });
      i++;
    } else {
      out.push({ event: e, id: e.id, ts: e.ts });
      j++;
    }
  }
  return out;
}

/** Algorand's DEXes go quiet for a minute at a time: say so, and count. */
function Quiet({ since }: { since: number | null }) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);
  const gap = since == null ? 0 : Math.floor(now - since);
  if (since == null || gap < 12) return <>newest first</>;
  const text = gap < 120 ? `${gap} s` : `${Math.floor(gap / 60)} min`;
  return <span className="quiet">quiet for {text} · newest first</span>;
}

export function Tape() {
  const trades = useLive((s) => s.trades);
  const events = useLive((s) => s.events);
  const meta = useLive((s) => s.meta);
  const p = usePrefs();
  const d = useDenom();
  const keepTrade = (t: Trade) => {
    if (p.hideBots && t.bot) return false;
    if (p.minUsd && (t.side === "arb" || (t.usd ?? 0) < p.minUsd)) return false;
    if (p.focus != null && !t.path.includes(p.focus)) return false;
    return true;
  };
  // Liquidations always pass the size filter: they're rare, and their
  // value isn't known from the call alone. Donations always show.
  const keepEvent = (e: ChainEvent) => {
    if (e.kind === "donation") return true;
    if (!p.events) return false;
    if (p.hideBots && e.bot) return false;
    if (p.minUsd && e.kind !== "liquidation" && (e.usd ?? 0) < p.minUsd) return false;
    if (p.focus != null && e.asset !== p.focus) return false;
    return true;
  };
  const shown = merge(trades.filter(keepTrade), events.filter(keepEvent)).slice(0, SHOWN);
  return (
    <section className="card tape">
      <div className="card-title">
        <span>{p.events ? "Live trades & transfers" : "Live trades"}</span>
        <span className="muted">
          {p.hideBots ? "bots hidden · " : ""}
          <Quiet since={shown[0]?.ts ?? null} />
        </span>
      </div>
      <div className="tape-list">
        {shown.map((it) =>
          it.trade ? (
            <Row key={`${it.id}-${it.trade.r}`} t={it.trade} meta={meta} d={d} />
          ) : (
            <EventRow key={`e${it.id}-${it.event!.r}`} e={it.event!} meta={meta} d={d} />
          ),
        )}
        {!shown.length && (
          <div className="tape-empty">
            {!trades.length
              ? "Waiting for the next block…"
              : p.focus != null
                ? `No trades of ${tickerOf(meta[p.focus], p.focus)} since you opened this${p.minUsd ? ` at $${p.minUsd} or more` : ""}. New ones show up here as they land.`
                : "No trades match the filters yet. They will show up here as they land."}
          </div>
        )}
      </div>
    </section>
  );
}
