"use client";

// The currency switcher, and the bar over the pond and tape when one asset
// is followed: its price, its hour, who's watching it, and a like.

import { chg, DENOMS, fmtPx, fmtVal, hasRate, sparkIn, useDenom } from "@/lib/denom";
import { fmtInt, loraAsset, tickerOf } from "@/lib/format";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { useLive } from "@/lib/store";
import { AssetIcon, Unverified } from "./AssetIcon";
import { Delta } from "./Delta";
import { LikeButton, Watchers } from "./Social";
import { Sparkline } from "./Sparkline";

export function DenomSwitch() {
  const p = usePrefs();
  const meta = useLive((s) => s.meta);
  // Re-checked each block: SOL can have no price until its pool trades.
  const avail = useLive((s) => DENOMS.map((d) => (hasRate(s, d.key) ? "1" : "0")).join(""));
  return (
    <div className="seg denoms" role="group" aria-label="Show prices in">
      {DENOMS.map((d, i) => {
        const ok = avail[i] === "1";
        return (
          <button
            key={d.key}
            aria-pressed={p.denom === d.key}
            disabled={!ok}
            title={ok ? `Prices and values in ${d.name}` : `${d.name}: no price yet (its pool hasn't traded)`}
            onClick={() => setPrefs({ denom: d.key })}
          >
            {d.id != null && <AssetIcon meta={meta[d.id]} id={d.id} size={14} />}
            {d.key}
          </button>
        );
      })}
    </div>
  );
}

export function FocusBar() {
  const focus = usePrefs().focus;
  const a = useLive((s) => (focus == null ? undefined : s.assets[focus]));
  const m = useLive((s) => (focus == null ? undefined : s.meta[focus]));
  const d = useDenom();
  if (focus == null) return null;
  return (
    <section className="card focusbar" aria-label="The asset you follow">
      <AssetIcon meta={m} id={focus} size={40} />
      <div className="fb-name">
        <b>{tickerOf(m, focus)}</b> <Unverified m={m} />
        <a className="muted" href={loraAsset(focus)} target="_blank" rel="noreferrer" title="Open it on Lora">
          {m?.name ?? "asset"} · {focus} ↗
        </a>
      </div>
      <div className="fb-price">
        <span className="num">{fmtPx(d, a?.p)}</span>
        <span className="fb-sub">
          <Delta c={chg(d, a?.c1h)} digits={2} /> <span className="faint">1h</span>
        </span>
      </div>
      {a && <Sparkline values={sparkIn(d, a.spark)} width={140} height={36} />}
      <div className="fb-kv">
        <span className="faint">Volume 1h</span>
        <b className="num">{fmtVal(d, a?.v)}</b>
      </div>
      <div className="fb-kv">
        <span className="faint">Swaps 1h</span>
        <b className="num">{fmtInt(a?.n ?? 0)}</b>
      </div>
      <span className="spacer" />
      <Watchers asset={focus} />
      <LikeButton asset={focus} />
      <button className="chip" onClick={() => setPrefs({ focus: null })} title="Show every asset again">
        Show all ✕
      </button>
    </section>
  );
}
