"use client";

// /coin?id=<asset id>: one coin's page. A static export can't prerender a
// page per asset id it doesn't know yet, so this one page reads the id from
// the query string.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { CoinView } from "@/components/CoinView";
import { Shell } from "@/components/Shell";
import { parseCoinId } from "@/lib/coin";

function Coin() {
  const id = parseCoinId(useSearchParams().get("id"));
  if (id == null) {
    return (
      <section className="card coin-missing">
        <h1>Which coin?</h1>
        <p className="muted">
          This page needs an asset id, like <code>/coin?id=386192725</code> for goBTC.
        </p>
        <Link className="btn primary" href="/">
          ← The whole market
        </Link>
      </section>
    );
  }
  return <CoinView key={id} id={id} />;
}

export default function CoinPage() {
  return (
    <Shell>
      <Suspense fallback={null}>
        <Coin />
      </Suspense>
    </Shell>
  );
}
