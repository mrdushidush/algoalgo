"use client";

// The Crypto, Stonks and Metals sections: Hyperliquid's perps in each, with
// their live price, 24h change, volume, open interest and funding, straight
// from Hyperliquid's public API in the visitor's browser (lib/hl/client.ts).
// A section's page is a dashboard (SectionDash.tsx) over the list of all of
// them; a market's page lists its section beside the chart.

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { fmtUnit } from "@/lib/chart/fmt";
import { fmtUsd } from "@/lib/format";
import { getTick, hlSpark, type HlMarket } from "@/lib/hl/client";
import { useHlMarkets, useLivePrices } from "@/lib/hl/hooks";
import { MORE, SECTIONS, sectionOf, sectionRows, type SectionKey } from "@/lib/hl/sections";
import { marketHref } from "@/lib/market";
import { TickerIcon } from "./AssetIcon";
import { Boundary } from "./Boundary";
import { Delta } from "./Delta";
import { fmtFunding, HlTape, SectionHeart, SectionMap, SectionTiles, TAPE_MINS, useFeed } from "./SectionDash";
import { Sparkline } from "./Sparkline";

const SITE_TITLE = "AlgoAlgo: Algorand DEX, live";

const change = (m: HlMarket) => {
  const t = getTick(m.coin);
  return t?.px != null && t.prev ? t.px / t.prev - 1 : null;
};
const volume = (m: HlMarket) => getTick(m.coin)?.vol || m.vol;

/** A price whose digits flash green or red as it moves. Hyperliquid's mids
 * move several times a second, so not the hot list's background flash: a
 * table of those reads as blinking. */
function PxCell({ px }: { px: number | null | undefined }) {
  const prev = useRef(px);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    if (px != null && prev.current != null && px !== prev.current) {
      setFlash(px > prev.current ? "flash-up" : "flash-down");
      const t = setTimeout(() => setFlash(""), 60);
      prev.current = px;
      return () => clearTimeout(t);
    }
    prev.current = px;
  }, [px]);
  return <span className={`mk-px num ${flash}`}>{fmtUnit("usd", px)}</span>;
}

function Name({ m, link }: { m: HlMarket; link?: boolean }) {
  return (
    <div className="asset">
      <TickerIcon ticker={m.ticker} size={26} />
      {link ? (
        <Link prefetch={false} href={marketHref(m.key)} onClick={(e) => e.stopPropagation()}>
          <b>{m.ticker}</b>
        </Link>
      ) : (
        <b>{m.ticker}</b>
      )}
      {m.name !== m.ticker && <span className="name">{m.name}</span>}
      {m.dex && (
        <span className="mk-dex" title={`Listed by ${m.dex}, one of the market makers that list their own markets on Hyperliquid (HIP-3)`}>
          {m.dex}
        </span>
      )}
    </div>
  );
}

function Loading({ list, failed, retry }: { list: HlMarket[] | null; failed: boolean; retry: () => void }) {
  if (failed) {
    return (
      <div className="mk-empty muted">
        Hyperliquid&apos;s market list didn&apos;t load.{" "}
        <button className="chip" onClick={retry}>
          Try again
        </button>
      </div>
    );
  }
  return list == null ? <div className="mk-empty muted">Loading Hyperliquid&apos;s markets…</div> : null;
}

type SortKey = "rank" | "chg" | "vol";
const SORTS: { k: SortKey; label: string }[] = [
  { k: "rank", label: "Biggest" },
  { k: "chg", label: "Movers" },
  { k: "vol", label: "Volume" },
];

/** How many of a section's busiest markets its heartbeat and tape follow. */
const FOLLOW = 30;

/** A section's own page, in the home page's language: its heartbeat, its
 * numbers, its map and its trades, then every market in it (SectionDash.tsx). */
export function SectionPage({ section }: { section: SectionKey }) {
  const s = SECTIONS.find((x) => x.key === section)!;
  const { list, failed, retry } = useHlMarkets();
  const all = useMemo(() => (list ? sectionRows(s, list) : []), [list, s]);
  const markets = useMemo(() => all.map((r) => r.m), [all]);
  // The section proper: crypto's largest coins, all of the others.
  const core = useMemo(() => markets.filter((m) => s.has(m)), [markets, s]);
  const follow = useMemo(() => [...core].sort((a, b) => b.vol - a.vol).slice(0, FOLLOW).map((m) => m.coin), [core]);
  useLivePrices(markets);
  const feed = useFeed(follow);

  useEffect(() => {
    document.title = `${s.label}: live prices and charts · AlgoAlgo`;
    return () => void (document.title = SITE_TITLE);
  }, [s.label]);

  return (
    <div className="markets">
      <Boundary name="heartbeat" quiet>
        <SectionHeart label={s.label} feed={feed} />
      </Boundary>
      <Boundary name="tiles">
        <SectionTiles section={section} markets={core} />
      </Boundary>
      <div className="main">
        <div className="left">
          <Boundary name="map">
            <SectionMap markets={core} feed={feed} pingTier={section === "crypto" ? 2 : 1} />
          </Boundary>
          <SectionTable label={s.label} all={all} list={list} failed={failed} retry={retry} />
        </div>
        <Boundary name="tape">
          <HlTape
            feed={feed}
            title="Live trades"
            mins={section === "crypto" ? TAPE_MINS.big : TAPE_MINS.small}
            min={section === "crypto" ? 10_000 : section === "stonks" ? 1_000 : 0}
          />
        </Boundary>
      </div>
    </div>
  );
}

/** A day of hourly closes, fetched once the row scrolls near (client.ts paces them). */
function SparkCell({ coin }: { coin: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [vals, setVals] = useState<number[] | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let dead = false;
    const io = new IntersectionObserver(
      (es) => {
        if (!es.some((e) => e.isIntersecting)) return;
        io.disconnect();
        hlSpark(coin)
          .then((v) => !dead && setVals(v))
          .catch(() => {});
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => {
      dead = true;
      io.disconnect();
    };
  }, [coin]);
  const px = getTick(coin)?.px;
  // The hour in progress closes at the price now.
  const series = vals && vals.length > 1 ? [...vals.slice(0, -1), px ?? vals[vals.length - 1]] : [];
  const up = series.length > 1 && series[series.length - 1] >= series[0];
  return (
    <span ref={ref} className="mk-spark">
      {series.length > 1 && <Sparkline values={series} width={96} height={28} stroke={up ? "var(--up)" : "var(--down)"} />}
    </span>
  );
}

/** Every market of the section: filter, sort, sub-headings. */
function SectionTable({
  label,
  all,
  list,
  failed,
  retry,
}: {
  label: string;
  all: { part: string; m: HlMarket }[];
  list: HlMarket[] | null;
  failed: boolean;
  retry: () => void;
}) {
  const router = useRouter();
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<SortKey>("rank");
  const needle = q.trim().toLowerCase();
  let rows = needle ? all.filter((r) => r.m.ticker.toLowerCase().includes(needle) || r.m.name.toLowerCase().includes(needle)) : all;
  // Movers: the biggest moves either way first.
  if (sort === "chg") rows = [...rows].sort((a, b) => Math.abs(change(b.m) ?? 0) - Math.abs(change(a.m) ?? 0));
  if (sort === "vol") rows = [...rows].sort((a, b) => volume(b.m) - volume(a.m));
  const parts = sort === "rank" && !needle && new Set(all.map((r) => r.part)).size > 1;

  return (
    <section className="card hot mk-list">
      <div className="card-title">
        <span>Every market</span>
        <label className="al-input mk-filter">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Filter ${label.toLowerCase()}`} aria-label={`Filter ${label}`} />
        </label>
        <div className="seg" role="group" aria-label="Sort">
          {SORTS.map((x) => (
            <button key={x.k} aria-pressed={sort === x.k} onClick={() => setSort(x.k)}>
              {x.label}
            </button>
          ))}
        </div>
      </div>
      {all.length > 0 && (
        <table>
          <thead>
            <tr>
              <th className="opt">#</th>
              <th>Market</th>
              <th>Price</th>
              <th>24h</th>
              <th className="spark-col">Last 24h</th>
              <th>Volume 24h</th>
              <th className="opt" title="Open positions, both sides, in USD">Open interest</th>
              <th className="opt" title="Funding per year at the rate now: positive, longs pay shorts">Funding</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const head = parts && (i === 0 || rows[i - 1].part !== r.part);
              const t = getTick(r.m.coin);
              return [
                head && (
                  <tr key={`p-${r.part}`} className="mk-part">
                    <td colSpan={8}>{r.part}</td>
                  </tr>
                ),
                <tr key={r.m.key} onClick={() => router.push(marketHref(r.m.key))} title="Open its chart">
                  <td className="num muted opt">{i + 1}</td>
                  <td>
                    <Name m={r.m} link />
                  </td>
                  <td>
                    <PxCell px={t?.px} />
                  </td>
                  <td>
                    <Delta c={change(r.m)} digits={2} />
                  </td>
                  <td className="spark-col">
                    <SparkCell coin={r.m.coin} />
                  </td>
                  <td className="num">{fmtUsd(volume(r.m))}</td>
                  <td className="num opt">{t?.oi != null ? fmtUsd(t.oi) : "—"}</td>
                  <td className="num opt muted">{fmtFunding(t?.funding)}</td>
                </tr>,
              ];
            })}
          </tbody>
        </table>
      )}
      {all.length > 0 && !rows.length && <div className="mk-empty muted">Nothing in {label} matches “{q.trim()}”.</div>}
      <Loading list={list} failed={failed} retry={retry} />
    </section>
  );
}

/** Beside a market's chart: the other markets of its section, the current one marked. */
export function SectionList({ current }: { current: HlMarket }) {
  const s = sectionOf(current) ?? MORE;
  const { list, failed, retry } = useHlMarkets();
  const router = useRouter();
  const rows = useMemo(() => (list ? sectionRows(s, list).slice(0, s.key === "more" ? 60 : undefined) : []), [list, s]);
  useLivePrices(useMemo(() => rows.map((r) => r.m), [rows]));
  const box = useRef<HTMLDivElement>(null);
  const placed = useRef(false);

  // The current market in view once the list is there (not on every update).
  useEffect(() => {
    if (placed.current || !rows.length) return;
    placed.current = true;
    const el = box.current?.querySelector<HTMLElement>("tr.focused");
    if (el && box.current) box.current.scrollTop = el.offsetTop - box.current.clientHeight / 3;
  }, [rows.length]);

  return (
    <section className="card hot mk-side">
      <div className="card-title">
        <span>{s.label}</span>
        {s.key !== "more" && (
          <Link href={`/${s.key}`} className="muted link">
            The whole list →
          </Link>
        )}
      </div>
      <div className="mk-scroll" ref={box}>
        {rows.length > 0 && (
          <table>
            <tbody>
              {rows.map((r) => (
                <tr
                  key={r.m.key}
                  className={r.m.coin === current.coin ? "focused" : ""}
                  onClick={() => router.push(marketHref(r.m.key))}
                  title="Open its chart"
                >
                  <td>
                    <Name m={r.m} />
                  </td>
                  <td>
                    <PxCell px={getTick(r.m.coin)?.px} />
                  </td>
                  <td>
                    <Delta c={change(r.m)} digits={2} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <Loading list={list} failed={failed} retry={retry} />
      </div>
    </section>
  );
}
