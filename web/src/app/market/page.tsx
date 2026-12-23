"use client";

// /market?s=hl:BTC (or hl:xyz:AAPL): a Hyperliquid market's page. Like
// /coin, one page that reads its market from the query string, since a
// static export can't prerender a page per market.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { MarketView } from "@/components/MarketView";
import { Shell } from "@/components/Shell";
import { isHl, marketHref, parseMarket } from "@/lib/market";

function Market() {
  const sym = parseMarket(useSearchParams().get("s"));
  if (sym == null || !isHl(sym)) {
    return (
      <section className="card coin-missing">
        <h1>Which market?</h1>
        <p className="muted">
          This page needs a Hyperliquid market, like <code>/market?s=hl:BTC</code> for Bitcoin or{" "}
          <code>/market?s=hl:xyz:AAPL</code> for Apple.
          {sym != null && (
            <>
              {" "}
              <Link prefetch={false} className="link" href={marketHref(sym)}>
                Asset {sym} is an Algorand coin: its page is here.
              </Link>
            </>
          )}
        </p>
        <Link className="btn primary" href="/crypto">
          ← Crypto
        </Link>
      </section>
    );
  }
  return <MarketView key={sym} sym={sym} />;
}

export default function MarketPage() {
  return (
    <Shell section="market">
      <Suspense fallback={null}>
        <Market />
      </Suspense>
    </Shell>
  );
}
