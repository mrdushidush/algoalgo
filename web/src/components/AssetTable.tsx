"use client";

// Every Algorand asset in a pool we follow, as one table: price, its moves
// over the last hour, day and week, volume, TVL, market cap and FDV, and
// its week as a line. Sorted by any column, searched by name, ticker or
// id, in any currency of the page's switch. Prices move live: an asset
// that traded in the last hour takes its price from the live feed.
//
// On the home page it's the last card (25 rows, loaded as it scrolls near);
// /assets is the same table on its own, its search and sort in the URL.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAssetTable, useSparks, type TableData, type TableRow } from "@/lib/assetTable";
import { coinHref } from "@/lib/coin";
import { fmtPx, fmtVal, USD, useDenom, type Denom } from "@/lib/denom";
import { fmtAge, fmtInt, tickerOf } from "@/lib/format";
import { live, useLive } from "@/lib/store";
import { ALGO, type AssetSum, type Meta } from "@/lib/types";
import { AssetIcon, Unverified } from "./AssetIcon";
import { Delta } from "./Delta";
import { PriceCell } from "./HotList";
import { Sparkline } from "./Sparkline";

// A table of a thousand rows, most of them dust: under this TVL (USD) an
// asset is hidden unless asked for (or searched).
const DUST_USD = 1000;
const MORE = 100;
// /assets' filters: at least this much TVL, this much volume over a day (USD),
// and an age in days (over it when negative).
const TVLS = [0, DUST_USD, 10_000, 100_000];
const VOLS = [0, 100, 1_000, 10_000];
const AGES: [number, string][] = [
  [0, "Any age"],
  [7, "Under 1 week"],
  [30, "Under 1 month"],
  [365, "Under 1 year"],
  [-365, "Over 1 year"],
];
const DAY = 86_400;

type Key = "rank" | "name" | "p" | "c1h" | "c1d" | "c7d" | "v1d" | "tvl" | "mc" | "fdv";
type Dir = "asc" | "desc";
const WIN = { c1h: 0, c1d: 1, c7d: 2 } as const;

/** A row as shown: in USD, its price live when the feed has it. */
type Shown = {
  r: TableRow;
  m: Meta | undefined;
  p: number | null;
  c: [number | null, number | null, number | null]; // in the chosen currency
};

const COLS: { k: Key; label: string; title?: string; opt?: boolean; first?: Dir }[] = [
  { k: "rank", label: "#", title: "Rank by TVL", opt: true, first: "asc" },
  { k: "name", label: "Asset", first: "asc" },
  { k: "p", label: "Price" },
  { k: "c1h", label: "1h", opt: true },
  { k: "c1d", label: "24h" },
  { k: "c7d", label: "7d", opt: true },
  { k: "v1d", label: "Volume 24h", opt: true },
  { k: "tvl", label: "TVL", title: "Total value locked: the value of every pool it's in, both sides" },
  {
    k: "mc",
    label: "Market cap",
    opt: true,
    title:
      "Price × circulating supply: its total less what its reserve address holds. Left blank past 1,000× its TVL (the supply then sits in a contract, or is a minting ceiling)",
  },
  {
    k: "fdv",
    label: "FDV",
    opt: true,
    title: "Fully diluted value: price × total supply. Left blank past 1,000× its TVL (a bridge's 2^64 ceiling, a stablecoin's unminted supply)",
  },
];

function changeOf(now: number | null, then: number | null): number | null {
  return now != null && then ? now / then - 1 : null;
}

/** A USD change as a change in the chosen currency, whose own USD change
 * over the same window is `own`. */
function inCurrency(c: number | null, own: number | null, usd: boolean): number | null {
  if (usd || c == null) return c;
  return own == null ? null : (1 + c) / (1 + own) - 1;
}

function sortValue(s: Shown, k: Key): number | string | null {
  switch (k) {
    case "rank":
      return s.r.rank;
    case "name":
      return tickerOf(s.m, s.r.id).toLowerCase();
    case "p":
      return s.p;
    case "c1h":
    case "c1d":
    case "c7d":
      return s.c[WIN[k]];
    case "v1d":
      return s.r.v[1];
    default:
      return s.r[k];
  }
}

/** Sorted by `k`, rows without a value last either way. */
function sortRows(rows: Shown[], k: Key, dir: Dir): Shown[] {
  const sign = dir === "asc" ? 1 : -1;
  const keyed = rows.map((s) => [sortValue(s, k), s] as const);
  keyed.sort(([a, sa], [b, sb]) => {
    if (a == null || b == null) return a == null ? (b == null ? sa.r.rank - sb.r.rank : 1) : -1;
    if (a < b) return -sign;
    if (a > b) return sign;
    return sa.r.rank - sb.r.rank;
  });
  return keyed.map(([, s]) => s);
}

function matches(s: Shown, q: string): boolean {
  if (!q) return true;
  const id = String(s.r.id);
  if (/^#?\d+$/.test(q)) return id.startsWith(q.replace("#", ""));
  return (s.m?.ticker ?? "").toLowerCase().includes(q) || (s.m?.name ?? "").toLowerCase().includes(q);
}

/** Every row in USD with its live price, and its changes in `d`. */
function useShown(data: TableData | null, d: Denom): Shown[] {
  const live = useLive((s) => s.assets);
  const algo = useLive((s) => s.algo);
  const algoUsd = useLive((s) => s.algoUsd);
  return useMemo(() => {
    if (!data) return [];
    const liveOf = (id: number): AssetSum | null | undefined => (id === ALGO ? algo : live[id]);
    const priceOf = (r: TableRow) => (r.id === ALGO ? algoUsd ?? r.p : liveOf(r.id)?.p ?? r.p);
    // The currency's own moves, to convert by (USD: none).
    const usd = d.key === "USD";
    const dRow = usd ? null : data.rows.find((r) => r.id === d.id);
    const own = [0, 1, 2].map((i) => (dRow ? changeOf(d.rate, dRow.then[i]) : null));
    return data.rows.map((r) => {
      const p = priceOf(r);
      const lv = liveOf(r.id);
      const c1h = lv?.c1h ?? changeOf(p, r.then[0]);
      const usdC = [c1h, changeOf(p, r.then[1]), changeOf(p, r.then[2])];
      // The currency itself (ALGO in ALGO) shows in USD.
      const self = r.id === d.id;
      const c = usdC.map((x, i) => inCurrency(x, own[i], usd || self)) as Shown["c"];
      return { r, m: data.meta[r.id], p, c };
    });
  }, [data, d, live, algo, algoUsd]);
}

/** A week of 4-hourly closes, in the chosen currency. */
function weekLine(lines: Record<number, (number | null)[]> | undefined, id: number, d: Denom): (number | null)[] | null {
  const line = lines?.[id];
  if (!line) return null;
  if (d.key === "USD" || d.id === id || d.id == null) return line;
  const den = lines?.[d.id];
  if (!den) return null;
  return line.map((v, i) => (v == null || !den[i] ? null : v / den[i]!));
}

/** A filter: a menu of numbers. */
function Choice({ label, value, set, on, all }: { label: string; value: number; set: (v: number) => void; on: boolean; all: [number, string][] }) {
  return (
    <select className={`asa-sel${on ? " on" : ""}`} aria-label={label} title={label} value={value} onChange={(e) => set(Number(e.target.value))}>
      {all.map(([v, text]) => (
        <option key={v} value={v}>
          {text}
        </option>
      ))}
    </select>
  );
}

export function AssetTable({ page = false }: { page?: boolean }) {
  const router = useRouter();
  const card = useRef<HTMLElement>(null);
  // The home page asks once the table nears the screen.
  const [near, setNear] = useState(page);
  useEffect(() => {
    if (near || !card.current) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "600px" });
    io.observe(card.current);
    return () => io.disconnect();
  }, [near]);

  const table = useAssetTable(near);
  const sparks = useSparks(near);
  const picked = useDenom();
  const shown = useShown(table.data, picked);

  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Key>("rank");
  const [dir, setDir] = useState<Dir>("asc");
  const [verified, setVerified] = useState(false);
  const [minTvl, setMinTvl] = useState(DUST_USD);
  const [minVol, setMinVol] = useState(0);
  const [age, setAge] = useState(0);
  const [limit, setLimit] = useState(page ? MORE : 25);

  // /assets keeps its search, sort and filters in the URL (shareable).
  const ready = useRef(!page);
  useEffect(() => {
    if (!page) return;
    const u = new URLSearchParams(window.location.search);
    const k = u.get("sort") as Key | null;
    if (k && COLS.some((c) => c.k === k)) setSort(k);
    const dr = u.get("dir");
    if (dr === "asc" || dr === "desc") setDir(dr);
    setQ(u.get("q")?.slice(0, 64) ?? "");
    setVerified(u.get("verified") === "1");
    const oneOf = (name: string, all: number[], none: number) => {
      const v = u.get(name);
      return v != null && all.includes(Number(v)) ? Number(v) : none;
    };
    setMinTvl(oneOf("tvl", TVLS, u.get("dust") === "1" ? 0 : DUST_USD)); // dust=1: links from before
    setMinVol(oneOf("vol", VOLS, 0));
    setAge(oneOf("age", AGES.map(([k]) => k), 0));
    ready.current = true;
  }, [page]);
  useEffect(() => {
    if (!page || !ready.current) return;
    const u = new URLSearchParams();
    if (q.trim()) u.set("q", q.trim());
    if (sort !== "rank") u.set("sort", sort);
    if (sort !== "rank" || dir !== "asc") u.set("dir", dir);
    if (verified) u.set("verified", "1");
    if (minTvl !== DUST_USD) u.set("tvl", String(minTvl));
    if (minVol) u.set("vol", String(minVol));
    if (age) u.set("age", String(age));
    const s = u.toString();
    window.history.replaceState(window.history.state, "", s ? `?${s}` : window.location.pathname);
  }, [page, q, sort, dir, verified, minTvl, minVol, age]);

  const needle = q.trim().toLowerCase();
  const { rows, hidden } = useMemo(() => {
    let list = shown.filter((s) => matches(s, needle));
    if (verified) list = list.filter((s) => s.m?.listed);
    if (minVol) list = list.filter((s) => s.r.v[1] >= minVol);
    if (age) {
      const since = Date.now() / 1000 - Math.abs(age) * DAY;
      list = list.filter((s) => s.r.created && (age > 0 ? s.r.created >= since : s.r.created < since));
    }
    const all = list.length;
    // A search finds dust too: it was asked for by name.
    const floor = needle && minTvl === DUST_USD ? 0 : minTvl;
    if (floor) list = list.filter((s) => (s.r.tvl ?? 0) >= floor || s.r.id === ALGO);
    return { rows: sortRows(list, sort, dir), hidden: all - list.length };
  }, [shown, needle, verified, minTvl, minVol, age, sort, dir]);
  const filtered = verified || minVol > 0 || age !== 0 || minTvl > DUST_USD;
  const clear = () => {
    setVerified(false);
    setMinTvl(DUST_USD);
    setMinVol(0);
    setAge(0);
  };

  const pick = (k: Key) => {
    const col = COLS.find((c) => c.k === k)!;
    if (k === sort) setDir(dir === "asc" ? "desc" : "asc");
    else {
      setSort(k);
      setDir(col.first ?? "desc");
    }
  };
  // Phones show the asset, its price, its 24h and one more column: TVL, or
  // the one sorted by if it isn't among those.
  const optCls = (c: (typeof COLS)[number]) => {
    if (c.k === "rank") return "opt";
    if (c.k === "tvl") return COLS.find((x) => x.k === sort)?.opt && sort !== "rank" ? "opt" : "";
    return c.opt && c.k !== sort ? "opt" : "";
  };
  const total = shown.length;

  return (
    <section className={`card hot asa${page ? " asa-page" : ""}`} ref={card} aria-label="Every Algorand asset">
      <div className="card-title">
        <span>
          {page ? <h1 className="asa-h1">Every Algorand asset</h1> : "Every asset"}
          {total > 0 && <span className="muted"> {fmtInt(total)} in our pools</span>}
        </span>
        <label className="al-input mk-filter">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, ticker or id" aria-label="Search assets" />
        </label>
        <div className="asa-ctl">
          <button className="chip" aria-pressed={verified} onClick={() => setVerified(!verified)} title="Only assets on Tinyman's public list (the rest may copy a name)">
            {verified ? "✓ " : ""}Verified
          </button>
          {page ? (
            <>
              <Choice label="Liquidity (TVL)" value={minTvl} set={setMinTvl} on={minTvl !== DUST_USD} all={TVLS.map((v) => [v, v ? `Liquidity $${fmtInt(v)}+` : "Any liquidity"])} />
              <Choice label="Volume over 24 hours" value={minVol} set={setMinVol} on={minVol > 0} all={VOLS.map((v) => [v, v ? `Volume $${fmtInt(v)}+` : "Any volume"])} />
              <Choice label="Age" value={age} set={setAge} on={age !== 0} all={AGES} />
            </>
          ) : (
            <button className="chip" aria-pressed={!minTvl} onClick={() => setMinTvl(minTvl ? 0 : DUST_USD)} title={`Assets with under $${fmtInt(DUST_USD)} of TVL`}>
              {minTvl ? "" : "✓ "}Dust too
            </button>
          )}
        </div>
      </div>
      {total > 0 && (
        <table>
          <thead>
            <tr>
              {COLS.map((c) => (
                <th key={c.k} className={optCls(c)} title={c.title} aria-sort={c.k === sort ? (dir === "asc" ? "ascending" : "descending") : undefined}>
                  <button className="asa-sort" onClick={() => pick(c.k)}>
                    {c.label}
                    {c.k === sort && <span className="asa-arrow">{dir === "asc" ? "▲" : "▼"}</span>}
                  </button>
                </th>
              ))}
              <th className="spark-col">Last 7 days</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((s) => {
              const id = s.r.id;
              // The currency itself (ALGO in ALGO) shows in USD.
              const dd = id === picked.id ? USD : picked;
              const line = weekLine(sparks.data?.lines, id, dd);
              const up = line ? (line[line.length - 1] ?? 0) >= (line.find((v) => v != null) ?? 0) : true;
              const href = coinHref(id);
              // The feed may not know a quiet coin's name: its page's title.
              const named = () => s.m && live.addMeta({ [id]: s.m });
              return (
                <tr key={id} onClickCapture={named} onClick={() => router.push(href)} title="Open its page">
                  <td className={`num muted ${optCls(COLS[0])}`}>{s.r.rank}</td>
                  <td>
                    <div className="asset">
                      <AssetIcon meta={s.m} id={id} size={28} />
                      <span className="asset-txt">
                        <span className="asa-tk">
                          <Link prefetch={false} href={href} onClick={(e) => e.stopPropagation()}>
                            <b>{tickerOf(s.m, id)}</b>
                          </Link>
                          <Unverified m={s.m} />
                        </span>
                        <span className="name">{s.m?.name}</span>
                        {age !== 0 && <span className="asa-age faint">{fmtAge(s.r.created, Date.now() / 1000)} old</span>}
                      </span>
                    </div>
                  </td>
                  <td>
                    <PriceCell p={s.p} d={dd} />
                  </td>
                  <td className={optCls(COLS[3])}>
                    <Delta c={s.c[0]} />
                  </td>
                  <td>
                    <Delta c={s.c[1]} />
                  </td>
                  <td className={optCls(COLS[5])}>
                    <Delta c={s.c[2]} />
                  </td>
                  <td className={`num ${optCls(COLS[6])}`} title={`${fmtInt(s.r.n[1])} swaps`}>
                    {s.r.v[1] > 0 ? fmtVal(picked, s.r.v[1]) : <span className="faint">—</span>}
                  </td>
                  <td className={`num ${optCls(COLS[7])}`}>{fmtVal(picked, s.r.tvl)}</td>
                  <td className={`num ${optCls(COLS[8])}`}>{s.r.mc != null ? fmtVal(picked, s.r.mc) : <span className="faint">—</span>}</td>
                  <td className={`num ${optCls(COLS[9])}`}>{s.r.fdv != null ? fmtVal(picked, s.r.fdv) : <span className="faint">—</span>}</td>
                  <td className="spark-col">
                    <span className="mk-spark">
                      {line && <Sparkline values={line} width={96} height={28} stroke={up ? "var(--up)" : "var(--down)"} />}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {total > 0 && !rows.length && (
        <div className="mk-empty muted">
          {needle ? `No asset matches “${q.trim()}”${filtered ? " with these filters" : ""}.` : "No asset passes these filters."}
          {filtered && (
            <button className="chip" onClick={clear}>
              Clear the filters
            </button>
          )}
        </div>
      )}
      {total > 0 && (
        <div className="asa-foot muted">
          <span>
            {fmtInt(Math.min(limit, rows.length))} of {fmtInt(rows.length)}
            {hidden > 0 && (
              <>
                {" "}
                · {fmtInt(hidden)} with under ${fmtInt(minTvl)} of TVL hidden{" "}
                <button className="link asa-link" onClick={() => setMinTvl(0)}>
                  show them
                </button>
              </>
            )}
          </span>
          <span className="asa-acts">
            {rows.length > limit && (
              <button className="btn" onClick={() => setLimit(limit + MORE)}>
                Show {fmtInt(Math.min(MORE, rows.length - limit))} more
              </button>
            )}
            {!page && (
              <Link className="btn" href="/assets">
                The whole table →
              </Link>
            )}
          </span>
        </div>
      )}
      {!table.data && (
        <div className="mk-empty muted">
          {table.error ? (
            <>
              The asset table didn&apos;t load.{" "}
              <button className="chip" onClick={table.retry}>
                Try again
              </button>
            </>
          ) : (
            "Loading every asset…"
          )}
        </div>
      )}
    </section>
  );
}
