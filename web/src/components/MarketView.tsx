"use client";

// A Hyperliquid market's page (/market?s=hl:BTC, hl:xyz:AAPL): its perp's
// price and 24h change, its chart (candles from Hyperliquid, the current one
// live over its websocket), and the rest of its section beside it. All of it
// comes from Hyperliquid's public API, called from the visitor's browser.

import Link from "next/link";
import { useEffect, useState } from "react";
import { fmtUnit } from "@/lib/chart/fmt";
import { fmtUsd } from "@/lib/format";
import { describeCoin, dexOf, followMids, loadMarkets, marketOf, useHlStatus, useTick, type HlMarket } from "@/lib/hl/client";
import { sectionOf } from "@/lib/hl/sections";
import { hlCoin, type MarketKey } from "@/lib/market";
import { useTween } from "@/lib/tween";
import { TickerIcon } from "./AssetIcon";
import { BookmarkButton } from "./Bookmarks";
import { Boundary } from "./Boundary";
import { useFlash } from "./CoinView";
import { Delta } from "./Delta";
import { SectionList } from "./Markets";
import { PriceChart } from "./PriceChart";

const SITE_TITLE = "AlgoAlgo: Algorand DEX, live";
const STATUS_CLASS = { live: "live", connecting: "warming", offline: "offline" } as const;

export function MarketView({ sym }: { sym: MarketKey }) {
  const coin = hlCoin(sym);
  const [m, setM] = useState<HlMarket>(() => describeCoin(coin));
  const t = useTick(coin);
  const status = useHlStatus();
  const px = t?.px ?? null;
  const shown = useTween(px, 600);
  const flash = useFlash(px);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let dead = false;
    loadMarkets()
      .then((list) => {
        const found = marketOf(list, coin);
        if (found && !dead) setM(found);
      })
      .catch(() => {});
    const off = followMids(dexOf(coin));
    return () => {
      dead = true;
      off();
    };
  }, [coin]);

  useEffect(() => {
    document.title = px != null ? `${m.ticker} ${fmtUnit("usd", px)} · AlgoAlgo` : `${m.ticker} · AlgoAlgo`;
  }, [m.ticker, px]);
  useEffect(() => () => void (document.title = SITE_TITLE), []);

  const c24 = px != null && t?.prev ? px / t.prev - 1 : null;
  const vol = t?.vol || m.vol;
  const sec = sectionOf(m);
  const venue = m.dex ? `${m.dex} on Hyperliquid` : "Hyperliquid";
  const what =
    m.group === "crypto"
      ? `${m.name}: Hyperliquid's perpetual future on it, traded around the clock. Funding keeps it near the coin's own price.`
      : `${m.name}: a perpetual future listed on Hyperliquid by ${m.dex}, traded around the clock. It follows the real market while that's open and trades on its own at night and on weekends, so its price can move before the market opens.`;

  return (
    <div className="coin">
      <nav className="crumbs">
        <Link href={sec ? `/${sec.key}` : "/"}>← {sec ? sec.label : "The whole market"}</Link>
      </nav>

      <section className="card coin-head">
        <TickerIcon ticker={m.ticker} size={56} />
        <div className="coin-name">
          <h1>{m.ticker}</h1>
          <div className="muted" title={what}>
            {m.name !== m.ticker ? `${m.name} · ` : ""}perpetual future · {venue}
          </div>
        </div>
        <div className="coin-price">
          <span className={`algo-price num ${flash}`}>{fmtUnit("usd", shown)}</span>
          <span className="coin-chg">
            <Delta c={c24} digits={2} /> <span className="faint">24h</span>
            {vol > 0 && <span className="faint">· {fmtUsd(vol)} traded</span>}
          </span>
        </div>
        <span className="spacer" />
        <div className="coin-acts">
          <span className={`status ${STATUS_CLASS[status]}`} title={`Hyperliquid's live feed: ${status}`}>
            <i /> {status}
          </span>
          <BookmarkButton mark={{ k: sym }} label={m.ticker} />
          <button
            className="chip"
            onClick={() => {
              navigator.clipboard?.writeText(window.location.href).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
            title="Copy this page's link"
          >
            {copied ? "Copied ✓" : "🔗 Copy link"}
          </button>
        </div>
      </section>

      <div className="coin-grid">
        <div className="left">
          <Boundary name="chart">
            <PriceChart sym={sym} ticker={m.ticker} live={{ usd: null, algo: null }} unit="usd" onUnit={() => {}} bookmark={{ k: sym }} />
          </Boundary>
          <section className="card">
            <div className="card-title">
              <span>About this market</span>
            </div>
            <p className="muted coin-note">
              {what} Prices and candles come straight from Hyperliquid&apos;s public API, which keeps the newest 5,000 candles of
              each size: 1-minute candles reach back about 3½ days, hourly ones about 7 months, daily ones to the market&apos;s
              first day.
            </p>
          </section>
        </div>
        <Boundary name="markets">
          <SectionList current={m} />
        </Boundary>
      </div>
    </div>
  );
}
