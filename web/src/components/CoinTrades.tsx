"use client";

// A coin's latest trades from the database (/v1/assets/{id}/swaps): the
// live tape only holds the market's last 250 trades, so a quiet coin's page
// would show none. One row per pool swap; a route's hops are separate rows.
// Asked again every 15 s while the page is visible.

import { useEffect, useState } from "react";
import { fmtVal, useDenom } from "@/lib/denom";
import { clock, fmtAmount, loraAccount, loraGroup, tickerOf } from "@/lib/format";
import { viaText } from "@/lib/routers";
import { API_URL, live, useLive } from "@/lib/store";
import type { AddrName, Meta } from "@/lib/types";
import { Addr } from "./Addr";
import { AssetIcon } from "./AssetIcon";

type Row = {
  ts: number;
  r: number;
  id: number;
  group: string | null;
  venue: string;
  pool: string;
  trader: string;
  bot: boolean;
  via: number | null;
  side: "buy" | "sell";
  amount: number;
  other: [number, number];
  usd: number | null;
};

const LIMIT = 50;

export function CoinTrades({ id }: { id: number }) {
  const liveMeta = useLive((s) => s.meta);
  const d = useDenom();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [meta, setMeta] = useState<Record<string, Meta>>({});
  const [err, setErr] = useState("");

  useEffect(() => {
    let dead = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      clearTimeout(timer);
      if (busy || dead) return;   // the one in flight schedules the next
      if (!document.hidden) {
        busy = true;
        try {
          const res = await fetch(`${API_URL}/v1/assets/${id}/swaps?limit=${LIMIT}`);
          if (!res.ok) throw new Error(res.status === 503 ? "the database is busy or off" : `the API said ${res.status}`);
          const j = (await res.json()) as { swaps: Row[]; meta: Record<string, Meta>; names?: Record<string, AddrName> };
          if (!dead) {
            live.addNames(j.names);
            live.addMeta(j.meta);
            setRows(j.swaps);
            setMeta(j.meta ?? {});
            setErr("");
          }
        } catch (e) {
          if (!dead) setErr((e as Error).message);
        } finally {
          busy = false;
        }
      }
      if (!dead) timer = setTimeout(load, 15_000);
    };
    // A page opened in a background tab loads when it's shown, not on the next tick.
    const onShow = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", onShow);
    load();
    return () => {
      dead = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [id]);

  const metaOf = (aid: number): Meta | undefined => liveMeta[aid] ?? meta[String(aid)];
  const me = metaOf(id);

  return (
    <section className="card hot coin-trades">
      <div className="card-title">
        <span>Recent trades</span>
        <span className="muted">each pool swap, newest first · from every block we stored</span>
      </div>
      {rows == null && !err && <div className="tape-empty">Loading trades…</div>}
      {err && rows == null && <div className="tape-empty">No trade history right now: {err}.</div>}
      {rows && !rows.length && <div className="tape-empty">No trades of {tickerOf(me, id)} stored yet.</div>}
      {rows && rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Side</th>
              <th>{tickerOf(me, id)}</th>
              <th className="opt">For</th>
              <th>Value</th>
              <th className="opt">Venue</th>
              <th>Trader</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => {
              const om = metaOf(t.other[0]);
              return (
                <tr key={`${t.id}-${t.side}-${t.pool}`} onClick={() => window.open(loraGroup(t.r, t.group ?? ""), "_blank", "noopener,noreferrer")} title="Open it on Lora">
                  <td className="num muted">{clock(t.ts)}</td>
                  <td>
                    <span className={`side ${t.side}`}>
                      <span className={t.side === "buy" ? "up-glyph" : "down-glyph"}>{t.side === "buy" ? "▲" : "▼"}</span> {t.side === "buy" ? "BUY" : "SELL"}
                    </span>
                  </td>
                  <td className="num">{fmtAmount(t.amount)}</td>
                  <td className="opt">
                    <span className="for">
                      <span className="num">{fmtAmount(t.other[1])}</span>
                      <AssetIcon meta={om} id={t.other[0]} size={16} />
                      {tickerOf(om, t.other[0])}
                    </span>
                  </td>
                  <td className="num">{t.usd != null ? fmtVal(d, t.usd) : "—"}</td>
                  <td className="opt muted">{t.venue}{t.via ? viaText(t.via) : ""}</td>
                  <td>
                    <a className="link" href={loraAccount(t.trader)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
                      <Addr a={t.trader} />
                    </a>
                    {t.bot && <span className="tag" style={{ marginLeft: 6 }}>BOT</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
