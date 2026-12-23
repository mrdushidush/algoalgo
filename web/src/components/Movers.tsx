"use client";

// Four short lists in a row, as on Vestige's home page: the hottest coins,
// the top gainers and losers of the last hour, and the coins most watched
// here. Each row opens the coin's page. Same numbers as the hot list, read
// at a glance.

import Link from "next/link";
import { coinHref } from "@/lib/coin";
import { chg, fmtVal, USD, useDenom, type Denom } from "@/lib/denom";
import { fmtInt, tickerOf } from "@/lib/format";
import { useLive } from "@/lib/store";
import { ALGO, USD_STABLES, type AssetSum } from "@/lib/types";
import { AssetIcon } from "./AssetIcon";
import { Delta } from "./Delta";

const N = 4;
// Movers need a little real volume (USD, last hour), as in the hot list.
export const MIN_MOVER_USD = 25;
// And a move Delta doesn't call flat (it prints "· 0.00%" under 0.05%).
export const MIN_MOVE = 0.0005;

type Row = { id: number; right: React.ReactNode };

function List({ title, glyph, cls, rows, empty }: { title: string; glyph: string; cls: string; rows: Row[]; empty: string }) {
  const meta = useLive((s) => s.meta);
  return (
    <section className={`card mover ${cls}`} aria-label={title}>
      <div className="mover-h">
        <span className="mover-g" aria-hidden>
          {glyph}
        </span>
        {title}
      </div>
      {rows.length ? (
        <ol className="mover-list">
          {rows.map((r) => (
            <li key={r.id}>
              <Link prefetch={false} href={coinHref(r.id)} className="mover-row">
                <AssetIcon meta={meta[r.id]} id={r.id} size={20} />
                <b>{tickerOf(meta[r.id], r.id)}</b>
                <span className="mover-name faint">{meta[r.id]?.name}</span>
                <span className="mover-r">{r.right}</span>
              </Link>
            </li>
          ))}
        </ol>
      ) : (
        <div className="mover-empty faint">{empty}</div>
      )}
    </section>
  );
}

export function Movers() {
  const assets = useLive((s) => s.assets);
  const watchers = useLive((s) => s.social?.watchers);
  const d = useDenom();
  // The denomination itself (FOLKS in FOLKS) moves in USD.
  const den = (id: number): Denom => (id === d.id ? USD : d);
  const c1h = (a: AssetSum) => chg(den(a.id), a.c1h);

  const coins = Object.values(assets).filter((a) => a.id !== ALGO && !USD_STABLES.has(a.id) && a.n > 0);
  const hot = coins
    .slice()
    .sort((a, b) => b.v - a.v)
    .slice(0, N)
    .map((a) => ({ id: a.id, right: <span className="num">{fmtVal(d, a.v)}</span> }));
  const moving = coins.filter((a) => a.v >= MIN_MOVER_USD && c1h(a) != null);
  const gainers = moving
    .filter((a) => c1h(a)! >= MIN_MOVE)
    .sort((a, b) => c1h(b)! - c1h(a)!)
    .slice(0, N)
    .map((a) => ({ id: a.id, right: <Delta c={c1h(a)} digits={2} /> }));
  const losers = moving
    .filter((a) => c1h(a)! <= -MIN_MOVE)
    .sort((a, b) => c1h(a)! - c1h(b)!)
    .slice(0, N)
    .map((a) => ({ id: a.id, right: <Delta c={c1h(a)} digits={2} /> }));
  const watched = Object.entries(watchers ?? {})
    .map(([id, n]) => ({ id: Number(id), n }))
    .filter((w) => w.n > 0 && !USD_STABLES.has(w.id))
    .sort((a, b) => b.n - a.n)
    .slice(0, N)
    .map((w) => ({
      id: w.id,
      right: (
        <span className="num muted" title={`${fmtInt(w.n)} people have watched it here`}>
          <span aria-hidden>👁</span> {fmtInt(w.n)}
        </span>
      ),
    }));

  return (
    <div className="movers">
      <List title="Hot" glyph="🔥" cls="mv-hot" rows={hot} empty="Fills as blocks come in." />
      <List title="Top gainers, 1h" glyph="▲" cls="mv-up" rows={gainers} empty="Nothing up this hour." />
      <List title="Top losers, 1h" glyph="▼" cls="mv-down" rows={losers} empty="Nothing down this hour." />
      <List title="Most watched" glyph="◉" cls="mv-watch" rows={watched} empty="No one yet." />
    </div>
  );
}
