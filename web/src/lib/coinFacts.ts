"use client";

// One coin's key numbers and its About block, as the server has them
// (/v1/assets/{id}/about, a minute old at most): asked when its page opens,
// and again once a minute while the tab is visible.

import { useEffect, useState } from "react";
import { API_URL } from "./store";

/** Where a coin trades deepest among the DEXes we link to, and the asset it's bought with there. */
export type TradeAt = { dex: "tinyman" | "pact"; with: number };

export type CoinNumbers = {
  p: number | null; // USD
  then_1d: number | null; // its USD price a day ago
  v_1d: number; // volume over a day, USD
  tvl: number;
  mc: number | null; // null: unknown, or past what its liquidity can back
  created: number | null; // unix s
  listed: boolean; // on Tinyman's public list
  lookalike?: boolean; // not on it, with a name that reads as one that is: no trade link
  trade: TradeAt | null;
};

export type CoinFacts = { asset: number; numbers?: CoinNumbers; html: string };

const EVERY_MS = 60_000;
const RETRY_MS = 6_000;

export function useCoinFacts(id: number | null): CoinFacts | null {
  const [facts, setFacts] = useState<CoinFacts | null>(null);
  useEffect(() => {
    if (id == null) return;
    let dead = false;
    let fails = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      let wait = EVERY_MS;
      if (!document.hidden) {
        try {
          const res = await fetch(`${API_URL}/v1/assets/${id}/about`);
          if (res.status === 404) return; // in no pool we follow
          if (!res.ok) throw new Error(`the API said ${res.status}`);
          const j = (await res.json()) as CoinFacts;
          fails = 0;
          if (!dead) setFacts(j);
        } catch {
          wait = Math.min(EVERY_MS, RETRY_MS * 2 ** fails++);
        }
      }
      if (!dead) timer = setTimeout(() => void ask(), wait);
    };
    void ask();
    return () => {
      dead = true;
      clearTimeout(timer);
    };
  }, [id]);
  return facts?.asset === id ? facts : null;
}

/** The DEX's own swap page, set to buy the coin. */
export function tradeHref(id: number, t: TradeAt): string {
  return t.dex === "pact" ? `https://app.pact.fi/swap?from=${t.with}&to=${id}` : `https://app.tinyman.org/swap?asset_in=${t.with}&asset_out=${id}`;
}
