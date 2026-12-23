"use client";

// The alerts menu: set one for this coin at a price, see and remove the
// ones set (on every coin), and let the browser notify when the tab is in
// the background. Alerts live in this browser (lib/chart/alerts.ts).

import Link from "next/link";
import { useState } from "react";
import { addAlert, clearFired, removeAlert, useAlerts, type Alert } from "@/lib/chart/alerts";
import { fmtUnit, unitOf, type Unit } from "@/lib/chart/fmt";
import { marketHref, type MarketKey } from "@/lib/market";
import { unlockAudio } from "@/lib/sound";
import { XIcon } from "./parts";

/** A price as plain digits for the input (6 significant). */
export function plainPrice(v: number): string {
  return String(Number(v.toPrecision(6)));
}

function when(ts: number): string {
  const d = new Date(ts * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${hm}`;
}

export function AlertsPanel({ asset, tk, unit, now, left }: { asset: MarketKey; tk: string; unit: Unit; now: number | null; left: number }) {
  const alerts = useAlerts();
  const [text, setText] = useState(() => (now != null ? plainPrice(now) : ""));
  const [perm, setPerm] = useState<NotificationPermission | "none">(() => (typeof Notification === "undefined" ? "none" : Notification.permission));
  const price = Number(text);
  const valid = text.trim() !== "" && isFinite(price) && price > 0;
  // The price now, as the field shows it (6 digits), is no level to cross.
  const same = valid && now != null && Math.abs(price - now) <= Math.abs(now) * 5e-6;
  const ok = valid && now != null && !same;

  const add = () => {
    if (!ok) return;
    unlockAudio(); // a click: the chime may play later
    if (addAlert({ asset, tk, unit, price }, now!)) setText("");
  };

  const mine = alerts.filter((a) => a.asset === asset && !a.fired);
  const others = alerts.filter((a) => a.asset !== asset && !a.fired);
  const fired = alerts.filter((a) => a.fired).sort((a, b) => b.fired!.at - a.fired!.at);

  const row = (a: Alert, link: boolean) => (
    <div key={a.id} className={`al-row${a.fired ? " fired" : ""}`}>
      <span className="al-what">
        {link ? (
          <Link prefetch={false} href={marketHref(a.asset, a.unit)} className="link">
            {a.tk}
          </Link>
        ) : (
          a.tk
        )}{" "}
        {a.fired ? (a.dir === "up" ? "rose to" : "fell to") : a.dir === "up" ? "rises to" : "falls to"} <span className="num ink">{fmtUnit(a.unit, a.price)}</span>
      </span>
      <span className="faint al-when">{a.fired ? `rang ${when(a.fired.at)} at ${fmtUnit(a.unit, a.fired.px)}` : `set ${when(a.at)}`}</span>
      <button className="al-x" onClick={() => removeAlert(a.id)} title="Remove this alert" aria-label={`Remove the alert on ${a.tk} at ${fmtUnit(a.unit, a.price)}`}>
        <XIcon />
      </button>
    </div>
  );

  return (
    <div className="ind-menu alerts-menu" role="dialog" aria-label="Price alerts" style={{ left }}>
      <div className="ind-h">New alert on {tk}</div>
      <form
        className="al-form"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <label className="al-input">
          <span className="faint">{unitOf(unit).sym || unitOf(unit).label}</span>
          <input type="number" inputMode="decimal" step="any" min="0" value={text} onChange={(e) => setText(e.target.value)} aria-label={`Alert price in ${unitOf(unit).label}`} autoFocus />
        </label>
        <button className="chip primary" type="submit" disabled={!ok}>
          Add alert
        </button>
      </form>
      <div className="al-hint faint">
        {now == null
          ? "No live price for this coin right now: an alert needs one to know which way it fires."
          : !valid
            ? `Now ${fmtUnit(unit, now)}.`
            : same
              ? "That's the price now: pick one above or below it."
              : `Rings when ${tk} ${price > now ? "rises" : "falls"} to ${fmtUnit(unit, price)} (now ${fmtUnit(unit, now)}).`}
      </div>
      {mine.length > 0 && <div className="ind-h">On {tk}</div>}
      {mine.map((a) => row(a, false))}
      {others.length > 0 && <div className="ind-h">On other coins</div>}
      {others.map((a) => row(a, true))}
      {fired.length > 0 && (
        <div className="ind-h al-h">
          Rang <button className="link-btn" onClick={clearFired}>clear</button>
        </div>
      )}
      {fired.slice(0, 8).map((a) => row(a, a.asset !== asset))}
      <div className="al-foot faint">
        Alerts ring (a chime and a pop-up) while AlgoAlgo is open in a tab, on any page. They&apos;re kept in this browser.{" "}
        {perm === "default" && (
          <button className="link-btn" onClick={() => Notification.requestPermission().then(setPerm)}>
            Also notify me when the tab is in the background
          </button>
        )}
        {perm === "granted" && "Browser notifications are on for when the tab is in the background."}
        {perm === "denied" && "Browser notifications are blocked for this site in your browser's settings."}
      </div>
    </div>
  );
}
