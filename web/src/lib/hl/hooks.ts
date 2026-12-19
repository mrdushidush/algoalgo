"use client";

// React hooks over client.ts for anything that lists Hyperliquid's markets:
// the section pages and lists (Markets.tsx) and the ticker band on every page
// (CoinTicker.tsx), kept apart from both so the band doesn't pull the
// section dashboards into every page.

import { useCallback, useEffect, useMemo, useState } from "react";
import { followMids, loadMarkets, onTicks, type HlMarket } from "./client";

/** Hyperliquid's market list, once a visit (null while it loads). */
export function useHlMarkets(): { list: HlMarket[] | null; failed: boolean; retry: () => void } {
  const [list, setList] = useState<HlMarket[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let dead = false;
    loadMarkets()
      .then((l) => !dead && setList(l))
      .catch(() => !dead && setFailed(true));
    return () => {
      dead = true;
    };
  }, [tries]);
  const retry = useCallback(() => {
    setFailed(false);
    setTries((n) => n + 1);
  }, []);
  return { list, failed, retry };
}

/** The same list, asked for only once `want` is true (the chat's $TICKERs):
 * null until then and while it loads, [] if it failed, so a caller falls back. */
export function useHlMarketsWhen(want: boolean): HlMarket[] | null {
  const [list, setList] = useState<HlMarket[] | null>(null);
  useEffect(() => {
    if (!want) return;
    let dead = false;
    loadMarkets()
      .then((l) => !dead && setList(l))
      .catch(() => !dead && setList([]));
    return () => {
      dead = true;
    };
  }, [want]);
  return want ? list : null;
}

/** Live prices for these markets: each one's dex followed while shown, and
 * a re-render at most every `ms` as they move. */
export function useLivePrices(markets: HlMarket[], ms = 1000) {
  const dexes = useMemo(() => JSON.stringify([...new Set(markets.map((m) => m.dex))].sort()), [markets]);
  const [, setN] = useState(0);
  useEffect(() => {
    const offs = (JSON.parse(dexes) as string[]).map((d) => followMids(d));
    return () => offs.forEach((off) => off());
  }, [dexes]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onTicks(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        setN((x) => x + 1);
      }, ms);
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [ms]);
}
