"use client";

// Whale alerts and the sounds: both listen to trades as they spill out.
// Liquidations, huge transfers and big xALGO stakes get a toast too.

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { onAlertFired, type Alert } from "@/lib/chart/alerts";
import { fmtUnit } from "@/lib/chart/fmt";
import { confetti } from "@/lib/confetti";
import { currentDenom, fmtVal } from "@/lib/denom";
import { fmtAmount, TIER_ICON, tickerOf } from "@/lib/format";
import { getPrefs } from "@/lib/prefs";
import { marketHref } from "@/lib/market";
import { blockSound, tradeSound } from "@/lib/sound";
import { live } from "@/lib/store";
import type { ChainEvent, Meta, Trade } from "@/lib/types";
import { addrText } from "./Addr";
import { AssetIcon } from "./AssetIcon";

/** The asset's logo with a little emoji badge (the size tier, ↗, ＋). */
function Badged({ id, meta, badge }: { id: number; meta?: Meta; badge?: string }) {
  return (
    <span className="toast-icon">
      <AssetIcon meta={meta} id={id} size={36} />
      {badge && <span className="toast-badge">{badge}</span>}
    </span>
  );
}

type Toast = { key: number; t?: Trade; e?: ChainEvent; al?: Alert; out: boolean };

const TOAST_MS = 7000;
const ALERT_TOAST_MS = 30_000;
// Arbitrage cycles that made at least this much get a toast too.
const ARB_TOAST_USD = 1;
// Every liquidation gets one; transfers and stakes from these sizes.
const TRANSFER_TOAST_USD = 25_000;
const STAKE_TOAST_USD = 5_000;

// Toasts only for assets a public list vouches for: a scam token's wash
// trades cost it just fees, and a toast would advertise it.
const vouched = (id: number) => live.state.meta[id]?.listed === true;

/** `chain`: Algorand's trades and events too (toasts and sounds), as on the
 * Algorand pages; the Hyperliquid pages get only alerts and donations. */
export function Toasts({ chain = true }: { chain?: boolean }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const chainOn = useRef(chain);
  useEffect(() => {
    chainOn.current = chain;
  }, [chain]);

  useEffect(() => {
    let lastRound = 0;
    const show = (toast: Omit<Toast, "key" | "out">, ms = TOAST_MS) => {
      const key = Math.random();
      setToasts((ts) => [...ts.slice(-3), { ...toast, key, out: false }]);
      setTimeout(() => setToasts((ts) => ts.map((x) => (x.key === key ? { ...x, out: true } : x))), ms);
      setTimeout(() => setToasts((ts) => ts.filter((x) => x.key !== key)), ms + 450);
    };
    // The visitor's own price alerts stay up longer, even if the tab was hidden.
    const offAlerts = onAlertFired((al) => show({ al }, ALERT_TOAST_MS));
    const offEvents = live.onEvent((e, isLive) => {
      if (!isLive || document.hidden) return;
      // A donation: always a toast, and confetti.
      if (e.kind === "donation") {
        show({ e });
        confetti();
        return;
      }
      const p = getPrefs();
      if (!chainOn.current || !p.events || (p.hideBots && e.bot)) return;
      const usd = e.usd ?? 0;
      const notable =
        e.kind === "liquidation" ||
        (e.kind === "transfer" && usd >= TRANSFER_TOAST_USD) ||
        ((e.kind === "mint" || e.kind === "burn") && usd >= STAKE_TOAST_USD);
      if (notable && vouched(e.asset)) show({ e });
    });
    const off = live.onTrade((t, isLive) => {
      if (!isLive || !chainOn.current) return;
      const p = getPrefs();
      if (p.hideBots && t.bot) return;
      if (p.sound) {
        if (t.r !== lastRound) blockSound();
        tradeSound(t.usd, t.side, t.tier);
      }
      lastRound = t.r;
      const notable = t.tier >= 4 || (t.side === "arb" && (t.profitUsd ?? 0) >= ARB_TOAST_USD);
      if (!notable || document.hidden || !t.path.every(vouched)) return;
      show({ t });
    });
    return () => {
      off();
      offEvents();
      offAlerts();
    };
  }, []);

  const meta = live.state.meta;
  const tk = (id: number) => tickerOf(meta[id], id);
  const fmtUsd = (v: number | null | undefined) => fmtVal(currentDenom(), v);

  return (
    <div className="toasts" aria-live="polite">
      {toasts.map(({ key, t, e, al, out }) => {
        if (al) {
          return (
            <div key={key} className={`toast alert ${out ? "out" : ""}`}>
              <span className="big">🔔</span>
              <div>
                <div className="t">
                  {al.tk} {al.dir === "up" ? "rose to" : "fell to"} {fmtUnit(al.unit, al.price)}
                </div>
                <div className="s">
                  Now {fmtUnit(al.unit, al.fired?.px)} · your alert ·{" "}
                  <Link prefetch={false} href={marketHref(al.asset, al.unit)} className="link">
                    open the chart
                  </Link>
                </div>
              </div>
              <button className="toast-x" aria-label="Dismiss" onClick={() => setToasts((ts) => ts.filter((x) => x.key !== key))}>
                ✕
              </button>
            </div>
          );
        }
        if (e) return <EventToast key={key} e={e} out={out} tk={tk} meta={meta} />;
        if (!t) return null;
        if (t.side === "arb") {
          return (
            <div key={key} className={`toast ${out ? "out" : ""}`}>
              <span className="big">⚡</span>
              <div>
                <div className="t">
                  Arbitrage: {(t.profit ?? 0) >= 0 ? "+" : ""}
                  {fmtAmount(t.profit ?? 0)} {tk(t.base)} ({fmtUsd(t.profitUsd)})
                </div>
                <div className="s">{t.path.map(tk).join(" → ")} · {t.venues.join(" + ")}</div>
              </div>
            </div>
          );
        }
        const buy = t.side === "buy";
        const baseAmt = buy ? t.out[1] : t.in[1];
        const quoteAmt = buy ? t.in[1] : t.out[1];
        return (
          <div key={key} className={`toast ${out ? "out" : ""}`}>
            <Badged id={t.base} meta={meta[t.base]} badge={TIER_ICON[t.tier]} />
            <div>
              <div className="t">
                Whale {buy ? "bought" : "sold"} {fmtAmount(baseAmt)} {tk(t.base)}
              </div>
              <div className="s">
                {fmtUsd(t.usd)} · for {fmtAmount(quoteAmt)} {tk(t.quote)} on {t.venues.join(" + ")}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function EventToast({ e, out, tk, meta }: { e: ChainEvent; out: boolean; tk: (id: number) => string; meta: Record<number, Meta> }) {
  const fmtUsd = (v: number | null | undefined) => fmtVal(currentDenom(), v);
  if (e.kind === "donation") {
    return (
      <div className={`toast gift ${out ? "out" : ""}`}>
        <Badged id={e.asset} meta={meta[e.asset]} badge="💚" />
        <div>
          <div className="t">
            {addrText(e.actor)} donated {fmtAmount(e.amount)} {tk(e.asset)}
          </div>
          <div className="s">Thank you! That keeps the heartbeat going.</div>
        </div>
      </div>
    );
  }
  let icon = "↗";
  let title: string;
  let sub: string;
  if (e.kind === "liquidation") {
    icon = "🔨";
    title = `Liquidation on Folks Finance`;
    sub = `${e.loan} loan${e.escrow ? ` ${addrText(e.escrow)}` : ""} · by ${addrText(e.actor)}`;
  } else if (e.kind === "transfer") {
    icon = TIER_ICON[e.tier] || "↗";
    title = `${fmtAmount(e.amount)} ${tk(e.asset)} moved`;
    sub = `${fmtUsd(e.usd)} · ${addrText(e.actor)} → ${addrText(e.to)}`;
  } else {
    icon = TIER_ICON[e.tier] || (e.kind === "mint" ? "＋" : "－");
    title = `${e.kind === "mint" ? "Staked" : "Unstaked"} ${fmtAmount(e.amount)} ${tk(e.asset)}`;
    sub = `${fmtUsd(e.usd)} · Folks xALGO · ${addrText(e.actor)}`;
  }
  return (
    <div className={`toast ${e.kind === "liquidation" ? "liq" : ""} ${out ? "out" : ""}`}>
      {e.kind === "liquidation" ? <span className="big">{icon}</span> : <Badged id={e.asset} meta={meta[e.asset]} badge={icon} />}
      <div>
        <div className="t">{title}</div>
        <div className="s">{sub}</div>
      </div>
    </div>
  );
}
