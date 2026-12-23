"use client";

// The hot list: the pond as a table (every number the bubbles encode),
// re-sorting live. Rows glide to their new rank (FLIP) and a price that
// moves flashes up or down.

import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { coinHref } from "@/lib/coin";
import { chg, fmtPx, fmtVal, sparkIn, USD, useDenom, type Denom } from "@/lib/denom";
import { fmtInt, tickerOf } from "@/lib/format";
import { usePrefs } from "@/lib/prefs";
import { useLive } from "@/lib/store";
import { ALGO, USD_STABLES, type AssetSum } from "@/lib/types";
import { AssetIcon, Unverified } from "./AssetIcon";
import { Delta } from "./Delta";
import { MIN_MOVE, MIN_MOVER_USD } from "./Movers";
import { LikeButton, Watchers } from "./Social";
import { Sparkline } from "./Sparkline";

type SortKey = "v" | "n" | "up" | "down" | "fans";
const SORTS: { k: SortKey; label: string }[] = [
  { k: "v", label: "Volume" },
  { k: "n", label: "Most swaps" },
  { k: "up", label: "Gainers" },
  { k: "down", label: "Losers" },
  { k: "fans", label: "♥ Loved" },
];
const ROWS = 25;

function sortRows(list: AssetSum[], k: SortKey, d: Denom, fans: (id: number) => number): AssetSum[] {
  const out = list.slice();
  if (k === "fans") out.sort((a, b) => fans(b.id) - fans(a.id) || b.v - a.v);
  else if (k === "v") out.sort((a, b) => b.v - a.v);
  else if (k === "n") out.sort((a, b) => b.n - a.n);
  else {
    // Movers need a little real volume, or dust pools fill the list.
    // Ranked by the change in the chosen currency.
    // Gainers rose and losers fell, by more than Delta calls flat.
    const den = (a: AssetSum) => (a.id === d.id ? USD : d);
    const c = (a: AssetSum) => (chg(den(a), a.c1h) ?? 0) * (k === "up" ? 1 : -1);
    return out.filter((a) => a.v >= MIN_MOVER_USD && c(a) >= MIN_MOVE).sort((a, b) => c(b) - c(a));
  }
  return out;
}

/** A price whose background flashes up or down as it moves. */
export function PriceCell({ p, d }: { p: number | null; d: Denom }) {
  const prev = useRef(p);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    if (p != null && prev.current != null && p !== prev.current) {
      setFlash(p > prev.current ? "flash-up" : "flash-down");
      const t = setTimeout(() => setFlash(""), 60);
      prev.current = p;
      return () => clearTimeout(t);
    }
    prev.current = p;
  }, [p]);
  return <span className={`price num ${flash}`}>{fmtPx(d, p)}</span>;
}

export function HotList() {
  const assets = useLive((s) => s.assets);
  const meta = useLive((s) => s.meta);
  const prefs = usePrefs();
  const router = useRouter();
  const d = useDenom();
  const social = useLive((s) => s.social);
  const [sort, setSort] = useState<SortKey>("v");
  const body = useRef<HTMLTableSectionElement>(null);
  const tops = useRef(new Map<number, number>());

  const list = Object.values(assets).filter((a) => a.id !== ALGO && !USD_STABLES.has(a.id) && a.n > 0);
  // Likes first, then watchers, for the "Loved" sort.
  const fans = (id: number) => (social?.likes[id] ?? 0) * 1000 + (social?.watchers[id] ?? 0);
  const rows = sortRows(list, sort, d, fans).slice(0, ROWS);

  // FLIP: each row starts where it was and glides to its new place.
  useLayoutEffect(() => {
    const tb = body.current;
    if (!tb) return;
    const next = new Map<number, number>();
    for (const tr of Array.from(tb.rows)) {
      const id = Number(tr.dataset.id);
      const top = tr.offsetTop;
      next.set(id, top);
      const was = tops.current.get(id);
      if (was != null && was !== top) {
        tr.animate([{ transform: `translateY(${was - top}px)` }, { transform: "none" }], {
          duration: 600,
          easing: "cubic-bezier(.2,.8,.2,1)",
        });
      }
    }
    tops.current = next;
  });

  return (
    <section className="card hot">
      <div className="card-title">
        <span>Hot right now</span>
        <div className="seg" role="group" aria-label="Sort">
          {SORTS.map((s) => (
            <button key={s.k} aria-pressed={sort === s.k} onClick={() => setSort(s.k)}>
              {s.label}
            </button>
          ))}
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th className="rank-col">#</th>
            <th>Asset</th>
            <th>Price</th>
            <th className="opt">5m</th>
            <th>1h</th>
            <th className="vol-col">Volume 1h</th>
            <th className="opt">Swaps</th>
            <th className="opt" title="Bought vs sold, last hour">Buys / sells</th>
            <th className="spark-col">Last hour</th>
            <th className="fans-col" title="People who watched it here (👁), and likes">Fans</th>
          </tr>
        </thead>
        <tbody ref={body}>
          {rows.map((a, i) => {
            const m = meta[a.id];
            const tot = a.b + a.s || 1;
            // The denomination itself (FOLKS in FOLKS) shows in USD.
            const dd = a.id === d.id ? USD : d;
            return (
              <tr
                key={a.id}
                data-id={a.id}
                className={prefs.focus === a.id ? "focused" : ""}
                onClick={() => router.push(coinHref(a.id))}
                title="Open its page"
              >
                <td className="num muted rank-col">{i + 1}</td>
                <td>
                  <div className="asset">
                    <AssetIcon meta={m} id={a.id} size={28} />
                    <span className="asset-txt">
                      <span className="asset-l1">
                        <b>{tickerOf(m, a.id)}</b>
                        <Unverified m={m} />
                      </span>
                      <span className="name">{m?.name}</span>
                    </span>
                  </div>
                </td>
                <td>
                  <PriceCell p={a.p} d={dd} />
                </td>
                <td className="opt">
                  <Delta c={chg(dd, a.c5m, "5m")} />
                </td>
                <td>
                  <Delta c={chg(dd, a.c1h)} />
                </td>
                <td className="num vol-col">{fmtVal(d, a.v)}</td>
                <td className="num opt">{fmtInt(a.n)}</td>
                <td className="opt" title={`bought ${fmtVal(d, a.b)} · sold ${fmtVal(d, a.s)}`}>
                  <span className="bs" aria-label={`bought ${fmtVal(d, a.b)}, sold ${fmtVal(d, a.s)}`}>
                    {a.b > 0 && <i className="b" style={{ width: `${(a.b / tot) * 100}%` }} />}
                    {a.s > 0 && <i className="s" style={{ width: `${(a.s / tot) * 100}%` }} />}
                  </span>
                </td>
                <td className="spark-col">
                  <Sparkline values={sparkIn(dd, a.spark)} width={96} height={26} />
                </td>
                <td className="fans-col">
                  <span className="fans">
                    <Watchers asset={a.id} now={false} />
                    <LikeButton asset={a.id} compact />
                  </span>
                </td>
              </tr>
            );
          })}
          {!rows.length && (
            <tr>
              <td colSpan={10} className="muted" style={{ textAlign: "center", padding: 24 }}>
                {list.length && sort === "up"
                  ? "Nothing up this hour."
                  : list.length && sort === "down"
                    ? "Nothing down this hour."
                    : "Nothing yet. The list fills as blocks come in."}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
