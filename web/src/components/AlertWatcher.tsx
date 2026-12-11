"use client";

// Checks the visitor's price alerts as prices move, on any page, and rings
// when one fires: a chime, a toast (Toasts.tsx), and a browser notification
// if the tab is in the background and notifications are allowed. Algorand
// assets are checked on every block of AlgoAlgo's live feed; Hyperliquid
// markets on every update of their dex's mid prices.

import { useEffect } from "react";
import { checkAlerts, onAlertFired, useAlerts } from "@/lib/chart/alerts";
import { fmtUnit, type Unit } from "@/lib/chart/fmt";
import { dexOf, followMids, getTick, onTicks } from "@/lib/hl/client";
import { asaOf, hlCoin, isHl, marketHref, type MarketKey } from "@/lib/market";
import { alertSound } from "@/lib/sound";
import { API_URL, live } from "@/lib/store";
import { ALGO } from "@/lib/types";

/** A market's price now, from its live feed (null if it isn't in it). */
export function livePrice(asset: MarketKey, unit: Unit): number | null {
  if (isHl(asset)) return unit === "usd" ? getTick(hlCoin(asset))?.px ?? null : null;
  const id = asaOf(asset);
  const s = live.state;
  // Only on live prices: while catching up, they can be minutes old.
  if (id == null || s.status !== "live") return null;
  if (id === ALGO) return unit === "usd" ? s.algoUsd : 1;
  const a = s.assets[id];
  if (!a) return null;
  if (unit === "usd") return a.p;
  return a.pa ?? (a.p != null && s.algoUsd ? a.p / s.algoUsd : null);
}

export function AlertWatcher() {
  const alerts = useAlerts();
  // The feeds the armed alerts need: AlgoAlgo's, and each Hyperliquid dex's mids.
  const armed = alerts.filter((a) => !a.fired);
  const needAlgo = armed.some((a) => !isHl(a.asset));
  const dexes = JSON.stringify([...new Set(armed.filter((a) => isHl(a.asset)).map((a) => dexOf(hlCoin(a.asset))))].sort());

  useEffect(() => {
    if (needAlgo) live.start(API_URL);
  }, [needAlgo]);

  useEffect(() => {
    const offs = (JSON.parse(dexes) as string[]).map((d) => followMids(d));
    return () => offs.forEach((off) => off());
  }, [dexes]);

  useEffect(() => {
    let seen: unknown = null;
    const checkAlgo = () => {
      const s = live.state;
      if (s.status !== "live" || s.assets === seen) return;
      seen = s.assets;
      checkAlerts(livePrice);
    };
    const offAlgo = live.subscribe(checkAlgo);
    const offHl = onTicks(() => checkAlerts(livePrice));
    const offFired = onAlertFired((a) => {
      alertSound();
      if (!document.hidden || typeof Notification === "undefined" || Notification.permission !== "granted") return;
      try {
        const n = new Notification(`${a.tk} ${a.dir === "up" ? "rose to" : "fell to"} ${fmtUnit(a.unit, a.price)}`, {
          body: `Now ${fmtUnit(a.unit, a.fired?.px)} · your price alert`,
          tag: `adx-alert-${a.id}`,
        });
        n.onclick = () => {
          window.focus();
          const href = marketHref(a.asset);
          if (window.location.pathname + window.location.search !== href) window.location.href = href;
          n.close();
        };
      } catch {}
    });
    checkAlgo();
    return () => {
      offAlgo();
      offHl();
      offFired();
    };
  }, []);
  return null;
}
