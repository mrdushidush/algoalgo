"use client";

// Find a market and open its chart, as TradingView's symbol search: by
// ticker or name. Empty, it lists the platform's sections: Algo ASAs (the
// Algorand coins traded in the last hour, AlgoAlgo's live feed), Crypto (the
// largest coins), Stonks (Nasdaq-100 and S&P 500 first, then the largest US
// companies) and Metals, all but the first Hyperliquid perps (sections.ts);
// then whatever else Hyperliquid lists. Any Algorand asset also opens by its id.
// Pairs too: "eth/btc" or "algo btc" opens that coin priced in the other
// (lib/pairs.ts), and the empty search lists the usual ones.
// Each row's star keeps it in the bookmarks' list shown now (Ctrl+B the
// highlighted one); opening one from a chart in full screen keeps the next
// chart full (lib/chart/full.ts).

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { activeList, inList, mark, toggleMark, useBookmarks, type Mark } from "@/lib/bookmarks";
import { carryFull } from "@/lib/chart/full";
import { fmtUnit, UNITS, unitOf, type Unit } from "@/lib/chart/fmt";
import { parseCoinId } from "@/lib/coin";
import { chg, fmtPx, useDenom } from "@/lib/denom";
import { tickerOf } from "@/lib/format";
import { getTick, loadMarkets, onTicks, type Group, type HlMarket } from "@/lib/hl/client";
import { MORE, SECTIONS } from "@/lib/hl/sections";
import { marketHref, type MarketKey } from "@/lib/market";
import { chgIn, pairHref, PAIRS, pairTicker, pxIn } from "@/lib/pairs";
import { API_URL, live, useLive } from "@/lib/store";
import { ALGO } from "@/lib/types";
import { AssetIcon, TickerIcon, Unverified } from "../AssetIcon";
import { StarIcon } from "../Bookmarks";
import { Delta } from "../Delta";

type Row =
  | { kind: "head"; label: string }
  | { kind: "hl"; key: MarketKey; m: HlMarket }
  | { kind: "algo"; key: MarketKey; id: number }
  | { kind: "pair"; key: string; id: number; q: Unit };

type Pick = Exclude<Row, { kind: "head" }>;

/** What a row's star keeps. */
const markOf = (r: Pick): Mark => (r.kind === "pair" ? mark(String(r.id), r.q) : mark(r.key));

const pairRow = (id: number, q: Unit): Row => ({ kind: "pair", key: `pair-${id}-${q}`, id, q });

/** "eth/btc", "algo btc", "sol/": a pair's two halves, else null. */
function splitPair(s: string): [string, string] | null {
  const m = /^\s*([^\s/]+)\s*(?:\/\s*|\s+)([^\s/]*)\s*$/.exec(s);
  return m ? [m[1], m[2]] : null;
}

/** The quotes a typed half names: usd (or usdc), algo, btc… ("" names them all). */
function quotesFor(t: string): Unit[] {
  // As they trade here: goBTC, goETH, wSOL.
  const s = t === "usdc" ? "usd" : t.replace(/^go(?=btc|eth)/, "").replace(/^w(?=sol)/, "");
  return UNITS.filter((u) => u.k.startsWith(s)).map((u) => u.k);
}

// The Hyperliquid sections, after Algo ASAs, each in its own order.
const HEADS = [...SECTIONS, MORE];
const ORDER: Record<Group, number> = { crypto: 1, index: 2, stock: 2, metal: 3, energy: 4, fx: 4, more: 4 };

export function SymbolSearch({ initial, close }: { initial: string; close: () => void }) {
  const [q, setQ] = useState(initial);
  const [sel, setSel] = useState(0);
  const [hl, setHl] = useState<HlMarket[] | null>(null);
  const [hlErr, setHlErr] = useState(false);
  const [, setTicks] = useState(0);
  const meta = useLive((s) => s.meta);
  const assets = useLive((s) => s.assets);
  const algo = useLive((s) => s.algo);
  const algoUsd = useLive((s) => s.algoUsd);
  const d = useDenom();
  const bm = useBookmarks();
  const blist = activeList(bm);
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    let dead = false;
    live.start(API_URL); // the Algorand coins
    loadMarkets()
      .then((l) => !dead && setHl(l))
      .catch(() => !dead && setHlErr(true));
    const off = onTicks(() => setTicks((x) => x + 1));
    return () => {
      dead = true;
      off();
    };
  }, []);

  const rows = useMemo<Row[]>(() => {
    const s = q.trim().toLowerCase();
    const markets = (hl ?? []).filter((m) => !m.alt || s);
    const algoIds = new Set<number>([...Object.keys(meta), ...Object.keys(assets)].map(Number));
    if (!s) {
      const out: Row[] = [];
      const algo = [...algoIds].filter((id) => assets[id]).sort((a, b) => (assets[b]?.v ?? 0) - (assets[a]?.v ?? 0)).slice(0, 12);
      if (algo.length) {
        out.push({ kind: "head", label: "Algo ASAs" });
        for (const id of algo) out.push({ kind: "algo", key: String(id), id });
        out.push({ kind: "head", label: "Pairs on Algorand" });
        for (const [id, qu] of PAIRS) out.push(pairRow(id, qu));
      }
      for (const { label, has, order } of HEADS) {
        const ms = markets.filter(has).sort((a, b) => order(a) - order(b) || b.vol - a.vol);
        if (!ms.length) continue;
        out.push({ kind: "head", label });
        for (const m of ms) out.push({ kind: "hl", key: m.key, m });
      }
      return out;
    }
    const vol = (id: number) => (id === ALGO ? Infinity : assets[id]?.v ?? 0);
    // "eth/btc": the coins the first half names, each in the quotes the second does.
    const halves = splitPair(s);
    if (halves) {
      const [bt, qt] = halves;
      const qs = quotesFor(qt);
      const bases = new Map<number, number>(); // asset id -> score
      for (const u of UNITS) if (u.id != null && (u.k === bt || quotesFor(bt).includes(u.k))) bases.set(u.id, u.k === bt ? 100 : 75);
      for (const id of algoIds) {
        const tk = tickerOf(meta[id], id).toLowerCase();
        let sc = tk === bt ? 90 : tk.startsWith(bt) ? 70 : 0;
        if (!sc) continue;
        if (meta[id]?.listed !== true) sc -= 15;
        if ((bases.get(id) ?? 0) < sc) bases.set(id, sc);
      }
      const ranked = [...bases].sort((a, b) => b[1] - a[1] || vol(b[0]) - vol(a[0])).slice(0, 4);
      const out: Row[] = [];
      for (const [id] of ranked) for (const qu of qs) if (unitOf(qu).id !== id) out.push(pairRow(id, qu));
      // Not a pair after all ("s&p 500"): search it as typed.
      if (out.length) return out;
    }
    type Hit = { row: Row; score: number; order: number; rank: number; vol: number };
    const hits: Hit[] = [];
    const score = (tk: string, name: string) =>
      tk === s ? 100 : tk.startsWith(s) ? 80 : tk.includes(s) ? 60 : name.includes(s) ? 40 : 0;
    // The usual pairs either half of which it names, after the coins themselves.
    for (const [id, qu] of PAIRS) {
      const b = pairTicker(meta[id], id).toLowerCase();
      if (b.startsWith(s) || unitOf(qu).label.toLowerCase().startsWith(s))
        hits.push({ row: pairRow(id, qu), score: 35, order: 6, rank: 1000, vol: 0 });
    }
    for (const m of markets) {
      let sc = score(m.ticker.toLowerCase(), m.name.toLowerCase());
      if (!sc && m.coin.toLowerCase() === s) sc = 100; // "xyz:aapl"
      if (!sc) continue;
      if (m.alt) sc -= 5;
      hits.push({ row: { kind: "hl", key: m.key, m }, score: sc, order: ORDER[m.group], rank: m.rank, vol: m.vol });
    }
    for (const id of algoIds) {
      const m = meta[id];
      let sc = score(tickerOf(m, id).toLowerCase(), (m?.name ?? "").toLowerCase());
      if (!sc && String(id).startsWith(s)) sc = 30;
      if (!sc) continue;
      // A coin no public list vouches for (a fake USDC) ranks below the real one.
      if (m?.listed !== true) sc -= 15;
      // Hyperliquid's BTC before an Algorand wrapped one of the same name.
      hits.push({ row: { kind: "algo", key: String(id), id }, score: sc - 1, order: 5, rank: 1000, vol: assets[id]?.v ?? 0 });
    }
    hits.sort((a, b) => b.score - a.score || a.order - b.order || a.rank - b.rank || b.vol - a.vol);
    const out = hits.slice(0, 40).map((h) => h.row);
    const asId = parseCoinId(s);
    if (asId != null && !out.some((r) => r.kind === "algo" && r.id === asId)) out.unshift({ kind: "algo", key: String(asId), id: asId });
    return out;
  }, [q, hl, meta, assets]);

  const picks = rows.filter((r): r is Pick => r.kind !== "head");
  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  const open = (r: Pick) => {
    carryFull();
    close();
    router.push(r.kind === "pair" ? pairHref(r.id, r.q) : marketHref(r.key));
  };
  const st = { algo, assets, algoUsd };

  /** A row: the market, opened by a click or Enter. */
  const rowButton = (r: Pick, n: number) => {
    const props = {
      id: `sym-${r.key}`,
      "data-i": n,
      role: "option",
      "aria-selected": n === sel,
      className: "sym-row",
      onPointerEnter: () => setSel(n),
      onClick: () => open(r),
    } as const;
    if (r.kind === "pair") {
      const qid = unitOf(r.q).id;
      const px = pxIn(st, r.id, r.q);
      return (
        <button {...props}>
          <AssetIcon meta={meta[r.id]} id={r.id} size={24} />
          <span className="sym-name">
            <b>
              {pairTicker(meta[r.id], r.id)}/{unitOf(r.q).label}
            </b>
            <span className="faint">
              {tickerOf(meta[r.id], r.id)}
              {qid == null ? " in US dollars" : ` in ${qid === ALGO ? "ALGO" : tickerOf(meta[qid], qid)}`} · Algorand
            </span>
          </span>
          <span className="sym-px num">
            {px != null ? fmtUnit(r.q, px) : ""} {px != null && <Delta c={chgIn(st, r.id, r.q)} digits={2} />}
          </span>
        </button>
      );
    }
    if (r.kind === "hl") {
      const m = r.m;
      const t = getTick(m.coin);
      const c24 = t?.px != null && t.prev ? t.px / t.prev - 1 : null;
      return (
        <button {...props}>
          <TickerIcon ticker={m.ticker} size={24} />
          <span className="sym-name">
            <b>{m.ticker}</b>
            <span className="faint">
              {m.name !== m.ticker ? m.name : ""}
              {m.dex ? ` · ${m.dex}` : ""}
            </span>
          </span>
          <span className="sym-px num">
            {t?.px != null ? fmtUnit("usd", t.px) : ""} {t?.px != null && <Delta c={c24} digits={2} />}
          </span>
        </button>
      );
    }
    const m = meta[r.id];
    const a = r.id === ALGO ? algo : assets[r.id];
    return (
      <button {...props}>
        <AssetIcon meta={m} id={r.id} size={24} />
        <span className="sym-name">
          <b>{tickerOf(m, r.id)}</b> <Unverified m={m} />
          <span className="faint">{m?.name ?? `Asset ${r.id}`} · Algorand</span>
        </span>
        <span className="sym-px num">
          {a?.p != null ? fmtPx(d, a.p) : ""} {a && <Delta c={chg(d, a.c1h)} digits={2} />}
        </span>
      </button>
    );
  };

  let i = -1;
  return (
    <div className="sym-back" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="sym-box" role="dialog" aria-label="Find a market">
        <div className="sym-in">
          <input
            ref={input}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Ticker, name or pair: BTC, AAPL, gold, eth/btc…"
            aria-label="Ticker, name or pair"
            aria-controls="sym-list"
            aria-activedescendant={picks[sel] ? `sym-${picks[sel].key}` : undefined}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                close();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel((x) => Math.min(picks.length - 1, x + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((x) => Math.max(0, x - 1));
              } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "b" && picks[sel]) {
                e.preventDefault();
                toggleMark(blist.id, markOf(picks[sel]));
              } else if (e.key === "Enter" && picks[sel]) {
                e.preventDefault();
                open(picks[sel]);
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="sym-list" id="sym-list" role="listbox" ref={list}>
          {rows.map((r) => {
            if (r.kind === "head") return <div key={`h-${r.label}`} className="sym-head faint">{r.label}</div>;
            const n = ++i;
            const mk = markOf(r);
            const kept = inList(blist, mk);
            return (
              <div key={r.key} className={`sym-item${kept ? " kept" : ""}`} role="none">
                {rowButton(r, n)}
                <button
                  className="sym-star"
                  tabIndex={-1}
                  aria-pressed={kept}
                  onClick={() => toggleMark(blist.id, mk)}
                  onPointerEnter={() => setSel(n)}
                  title={`${kept ? "Take it out of" : "Keep it in"} your “${blist.name}” bookmarks (Ctrl+B)`}
                  aria-label={kept ? `Take it out of “${blist.name}”` : `Bookmark it in “${blist.name}”`}
                >
                  <StarIcon filled={kept} />
                </button>
              </div>
            );
          })}
          {!picks.length && (
            <div className="sym-none faint">
              {hl == null && !hlErr ? "Loading Hyperliquid's markets…" : "Nothing matches. An Algorand asset id opens any Algorand coin."}
            </div>
          )}
          {hlErr && <div className="sym-none faint">Hyperliquid's market list didn't load; Algorand coins only.</div>}
        </div>
        <div className="sym-foot faint">Stocks, indices, metals and coins: perpetual futures on Hyperliquid, traded 24/7 · Data: Hyperliquid</div>
      </div>
    </div>
  );
}
