"use client";

// The ticker band above every page, showing the page's own section:
// - Algorand's pages: ALGO and the 50 most traded assets of the last hour,
//   logo, price and 1h change. The order is re-ranked once a minute (so the
//   band doesn't reshuffle under the reader).
// - Crypto, Stonks and Metals: the section's markets on Hyperliquid in its
//   own order (BTC, the S&P 500, gold first), price and 24h change. A
//   market's page shows its section's band (Hyperliquid's other markets, by
//   volume, for one in no section).
// Prices update live and flash when they move. Hover pauses it, a click
// follows the asset.

import { useRouter, useSearchParams } from "next/navigation";
import { memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fmtUnit } from "@/lib/chart/fmt";
import { coinHref } from "@/lib/coin";
import { chg, fmtPx, USD, useDenom, type Denom } from "@/lib/denom";
import { describeCoin, getTick, type HlMarket } from "@/lib/hl/client";
import { useHlMarkets, useLivePrices } from "@/lib/hl/hooks";
import { MORE, SECTIONS, sectionOf, sectionRows, type Section } from "@/lib/hl/sections";
import { hlCoin, isHl, marketHref, parseMarket } from "@/lib/market";
import { live, useLive } from "@/lib/store";
import { ALGO, USD_STABLES, type AssetSum, type Meta } from "@/lib/types";
import { AssetIcon, TickerIcon } from "./AssetIcon";
import { Delta } from "./Delta";
import type { PageSection } from "./SectionTabs";

const COUNT = 50;
const RERANK_MS = 60_000;
const PX_PER_S = 42;
/** A short section (Metals has 5) repeats until a lap is this many items,
 * so the band never scrolls half empty on a wide screen. */
const MIN_LAP = 24;

export function CoinTicker({ section }: { section: PageSection }) {
  if (section === "algo") return <AlgoBand />;
  if (section === "market") {
    return (
      <Suspense fallback={<div className="ticker" aria-hidden />}>
        <MarketBand />
      </Suspense>
    );
  }
  return <HlBand s={SECTIONS.find((x) => x.key === section)!} />;
}

/** On /market: the band of the section the market in the URL belongs to. */
function MarketBand() {
  const sym = parseMarket(useSearchParams().get("s"));
  if (sym == null || !isHl(sym)) return <AlgoBand />;
  return <HlBand s={sectionOf(describeCoin(hlCoin(sym))) ?? MORE} />;
}

/** "flash-up" or "flash-down" for a moment when the value moves. */
function useFlash(v: number | null): string {
  const prev = useRef(v);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    if (v != null && prev.current != null && v !== prev.current) {
      setFlash(v > prev.current ? "flash-up" : "flash-down");
      const t = setTimeout(() => setFlash(""), 60);
      prev.current = v;
      return () => clearTimeout(t);
    }
    prev.current = v;
  }, [v]);
  return flash;
}

/** The scrolling band: a lap of items twice over, at a constant speed
 * whatever its length (re-measured when `sig`, the lap's makeup, changes). */
function Band({ label, sig, row }: { label: string; sig: string; row: (copy: number) => React.ReactNode }) {
  const track = useRef<HTMLDivElement>(null);
  const [dur, setDur] = useState(120);
  useLayoutEffect(() => {
    const el = track.current;
    if (!el) return;
    const half = el.scrollWidth / 2;
    if (half > 0) setDur(Math.max(30, half / PX_PER_S));
  }, [sig]);
  return (
    <div className="ticker" aria-label={label}>
      <div className="ticker-track" ref={track} style={{ animationDuration: `${dur}s` }}>
        {row(0)}
        <span aria-hidden style={{ display: "contents" }}>
          {row(1)}
        </span>
      </div>
    </div>
  );
}

// --- Algorand: AlgoAlgo's own feed ---

function topIds(): number[] {
  // Only assets a public list vouches for: wash trades cost a scam token just fees.
  const meta = live.state.meta;
  const list = Object.values(live.state.assets).filter(
    (a) => a.id !== ALGO && !USD_STABLES.has(a.id) && a.p != null && a.n > 0 && meta[a.id]?.listed === true,
  );
  list.sort((a, b) => b.v - a.v);
  return [ALGO, ...list.slice(0, COUNT).map((a) => a.id)];
}

const Item = memo(function Item({ a, m, id, d }: { a: AssetSum | null | undefined; m?: Meta; id: number; d: Denom }) {
  const router = useRouter();
  const flash = useFlash(a?.p ?? null);
  return (
    <button className={`tick ${flash}`} onClick={() => id !== ALGO && router.push(coinHref(id))} tabIndex={-1}>
      <AssetIcon meta={m} id={id} size={20} />
      <b>{m?.ticker ?? `#${id}`}</b>
      {/* The denomination itself (1 BTC in BTC) shows in USD instead. */}
      <span className="num">{fmtPx(id === d.id ? USD : d, a?.p ?? null)}</span>
      <Delta c={id === d.id ? a?.c1h : chg(d, a?.c1h)} />
    </button>
  );
});

function AlgoBand() {
  const assets = useLive((s) => s.assets);
  const algo = useLive((s) => s.algo);
  const meta = useLive((s) => s.meta);
  const d = useDenom();
  const [ids, setIds] = useState<number[]>([]);

  // First ranking as soon as assets arrive, then once a minute.
  const have = Object.keys(assets).length > 0;
  useEffect(() => {
    if (!have) return;
    setIds(topIds());
    const t = setInterval(() => setIds(topIds()), RERANK_MS);
    return () => clearInterval(t);
  }, [have]);

  if (!ids.length) return <div className="ticker" aria-hidden />;
  const row = (copy: number) =>
    ids.map((id) => <Item key={`${copy}-${id}`} id={id} a={id === ALGO ? algo : assets[id]} m={meta[id]} d={d} />);
  return <Band label="Most traded assets, last hour" sig={ids.join(",")} row={row} />;
}

// --- Hyperliquid: a section's markets ---

const HlItem = memo(function HlItem({ m, px, c }: { m: HlMarket; px: number | null; c: number | null }) {
  const router = useRouter();
  // The digits flash, not the chip: Hyperliquid's mids move several times a
  // second, and a band of flashing chips reads as blinking (as the lists do).
  const flash = useFlash(px);
  return (
    <button className="tick" onClick={() => router.push(marketHref(m.key))} tabIndex={-1} title={m.name !== m.ticker ? m.name : undefined}>
      <TickerIcon ticker={m.ticker} size={20} />
      <b>{m.ticker}</b>
      <span className={`mk-px num ${flash}`}>{fmtUnit("usd", px)}</span>
      <Delta c={c} />
    </button>
  );
});

function HlBand({ s }: { s: Section }) {
  const { list } = useHlMarkets();
  // The section proper (crypto's largest coins, not every coin), in its order.
  const markets = useMemo(
    () =>
      list
        ? sectionRows(s, list)
            .map((r) => r.m)
            .filter((m) => s.has(m) && getTick(m.coin)?.px != null)
            .slice(0, COUNT)
        : [],
    [list, s],
  );
  useLivePrices(markets);

  if (!markets.length) return <div className="ticker" aria-hidden />;
  const lap = Array.from({ length: Math.ceil(MIN_LAP / markets.length) }, () => markets).flat();
  const row = (copy: number) =>
    lap.map((m, i) => {
      const t = getTick(m.coin);
      const px = t?.px ?? null;
      return <HlItem key={`${copy}-${i}-${m.key}`} m={m} px={px} c={px != null && t?.prev ? px / t.prev - 1 : null} />;
    });
  return <Band label={`${s.label} on Hyperliquid: price and 24h change`} sig={`${s.key}:${lap.length}`} row={row} />;
}
