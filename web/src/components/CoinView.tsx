"use client";

// One coin's page: its price (live), its chart, the last hour in numbers,
// and its trades as they land. Opening it tells the server the visitor is
// watching this coin (the same as following it on the home page), and the
// tape beside it shows only its trades.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { fmtUnit, isUnit, unitOf } from "@/lib/chart/fmt";
import { mark } from "@/lib/bookmarks";
import { tradeHref, useCoinFacts } from "@/lib/coinFacts";
import { fmtPx, fmtVal, USD, useDenom } from "@/lib/denom";
import { fmtAge, fmtAmount, fmtInt, loraAsset, tickerOf } from "@/lib/format";
import { chgIn, pairHref, pairTicker, pxIn } from "@/lib/pairs";
import { setPrefs } from "@/lib/prefs";
import { useLive } from "@/lib/store";
import { useTween } from "@/lib/tween";
import { ALGO } from "@/lib/types";
import { AssetIcon, Unverified } from "./AssetIcon";
import { BookmarkButton } from "./Bookmarks";
import { Boundary } from "./Boundary";
import { CoinTrades } from "./CoinTrades";
import { Delta } from "./Delta";
import { PriceChart, type Unit } from "./PriceChart";
import { LikeButton, Watchers } from "./Social";
import { Tape } from "./Tape";

const SITE_TITLE = "AlgoAlgo: Algorand DEX, live";

export function useFlash(value: number | null | undefined) {
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    const v = value ?? null;
    if (v != null && prev.current != null && v !== prev.current) {
      setFlash(v > prev.current ? "flash-up" : "flash-down");
      const t = setTimeout(() => setFlash(""), 60);
      prev.current = v;
      return () => clearTimeout(t);
    }
    prev.current = v;
  }, [value]);
  return flash;
}

function ago(ts: number, now: number): string {
  const s = Math.max(0, Math.round(now - ts));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  return `${Math.floor(s / 3600)} h ago`;
}

export function CoinView({ id }: { id: number }) {
  // ALGO's own summary comes apart from the other coins'.
  const a = useLive((s) => (id === ALGO ? s.algo ?? undefined : s.assets[id]));
  const m = useLive((s) => s.meta[id]);
  const status = useLive((s) => s.status);
  const algoUsd = useLive((s) => s.algoUsd);
  const d = useDenom();
  const router = useRouter();
  // What the page is priced in: ?q= (usd, algo, or a coin: ?q=btc is the
  // pair in BTC), else the visitor's currency. Never the coin in itself.
  const q = useSearchParams().get("q");
  const own = (u: string | null | undefined): u is Unit => isUnit(u) && unitOf(u).id !== id;
  const unit: Unit = own(q) ? q : own(d.key.toLowerCase()) ? (d.key.toLowerCase() as Unit) : "usd";
  const setUnit = (u: Unit) => router.replace(pairHref(id, u), { scroll: false });
  // The server's key numbers, of the coin and of the one it's priced in.
  const qid = unitOf(unit).id;
  const facts = useCoinFacts(id);
  const n = facts?.numbers;
  const qn = useCoinFacts(qid)?.numbers;
  const livePx = useLive((s) => pxIn(s, id, unit));
  const usd = useLive((s) => pxIn(s, id, "usd")) ?? n?.p ?? null;
  const qUsd = useLive((s) => (qid == null ? 1 : pxIn(s, qid, "usd"))) ?? qn?.p ?? null;
  // Not traded in the last hour, it isn't in the feed: the server's price.
  const px = livePx ?? (usd != null && qUsd ? usd / qUsd : null);
  const c1d = dayChange(usd, n?.then_1d, qid == null ? null : { now: qUsd, then: qn?.then_1d });
  const c5m = useLive((s) => chgIn(s, id, unit, "5m"));
  const c1h = useLive((s) => chgIn(s, id, unit));
  const shown = useTween(px, 600);
  const flash = useFlash(px);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const ticker = tickerOf(m, id);
  // In a pair it's named for the coin it stands for: ETH/BTC (goETH in goBTC).
  const pair = unit === "usd" ? null : `${pairTicker(m, id)}/${unitOf(unit).label}`;
  const qm = useLive((s) => (qid == null ? undefined : s.meta[qid]));
  // What a bookmark keeps: the pair the link names (?q=), else the coin.
  const bm = mark(String(id), own(q) ? q : null);

  // The server's summary of this coin (adx/api/seo.py), sent at the end of
  // the page for crawlers that run no JavaScript: moved in under the trades.
  // Opened from another page there is none (or another coin's, dropped): the
  // same block comes with the key numbers. The slot has no children of
  // React's, so React never touches what's moved in; it goes with the slot.
  const aboutSlot = useRef<HTMLDivElement>(null);
  const aboutHtml = facts?.html;
  useEffect(() => {
    const slot = aboutSlot.current;
    const el = document.getElementById("adx-about");
    if (el?.dataset.id === String(id)) {
      if (slot && !slot.contains(el)) slot.appendChild(el);
      return;
    }
    el?.remove();
    if (!aboutHtml) return;
    // The server's own HTML, its names escaped (seo.py about_html).
    const block = new DOMParser().parseFromString(aboutHtml, "text/html").getElementById("adx-about");
    if (block) slot?.replaceChildren(document.importNode(block, true));
  }, [id, aboutHtml]);

  // Watching this coin: the server counts it, the tape shows only its trades.
  useEffect(() => {
    setPrefs({ focus: id });
    window.scrollTo(0, 0);
    return () => setPrefs({ focus: null });
  }, [id]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, []);

  // The tab says what it is and where it trades.
  // Every second too: a move from one coin's page to another's resets the
  // title after this ran, and a pair's price can hold still for minutes.
  useEffect(() => {
    const name = pair ?? ticker;
    document.title = px != null ? `${name} ${fmtUnit(unit, px)} · AlgoAlgo` : `${name} · AlgoAlgo`;
  }, [ticker, pair, px, unit, now]);
  useEffect(() => () => void (document.title = SITE_TITLE), []);

  const known = !!(a || m);
  const tot = a ? a.b + a.s || 1 : 1;
  const priceAlgo = a?.pa ?? (a?.p != null && algoUsd ? a.p / algoUsd : null);

  return (
    <div className="coin">
      <nav className="crumbs">
        <Link href="/">← The whole market</Link>
      </nav>

      <section className="card coin-head">
        <AssetIcon meta={m} id={id} size={56} />
        <div className="coin-name">
          <h1>
            {pair ?? ticker} <Unverified m={m} />
          </h1>
          <div className="muted">
            {m?.name ?? (status === "live" ? `Asset ${id}` : "…")}
            {/* The coin a pair is quoted in, as it trades here: goBTC for BTC. */}
            {qid != null && qid !== ALGO ? ` in ${tickerOf(qm, qid)}` : ""} ·{" "}
            {id === ALGO ? (
              <span>Algorand&apos;s own coin</span>
            ) : (
              <a href={loraAsset(id)} target="_blank" rel="noreferrer" className="link" title="Open it on Lora, the block explorer">
                ASA {id} ↗
              </a>
            )}
          </div>
        </div>
        <div className="coin-price">
          <span className={`algo-price num ${flash}`}>{shown != null ? fmtUnit(unit, shown) : "—"}</span>
          <span className="coin-chg">
            <Delta c={c5m} digits={2} /> <span className="faint">5m</span>
            <Delta c={c1h} digits={2} /> <span className="faint">1h</span>
            <Delta c={c1d} digits={2} /> <span className="faint">24h</span>
          </span>
        </div>
        <span className="spacer" />
        <div className="coin-acts">
          <Watchers asset={id} />
          <LikeButton asset={id} />
          <BookmarkButton mark={bm} label={bm.q ? `${pairTicker(m, id)}/${unitOf(bm.q).label}` : ticker} />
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
        <div className="coin-key">
          <Stat k="Liquidity" v={fmtVal(d, n?.tvl)} title="The value of every pool it's in, both sides" />
          <Stat k="Volume 24h" v={fmtVal(d, n?.v_1d)} />
          <Stat
            k="Market cap"
            v={fmtVal(d, n?.mc)}
            title={n && n.mc == null ? "Not shown: its supply isn't known, or it's worth over 1,000 times the coin's liquidity" : "Price × circulating supply"}
          />
          <Stat k="Age" v={fmtAge(n?.created, now)} title={n?.created ? `Created ${new Date(n.created * 1000).toISOString().slice(0, 10)}` : undefined} />
          {n?.trade && (
            <div className="coin-buy">
              <a className="chip primary" href={tradeHref(id, n.trade)} target="_blank" rel="noopener noreferrer" title="Opens the DEX's own site. You trade there, with your own wallet.">
                Trade on {n.trade.dex === "pact" ? "Pact" : "Tinyman"} ↗
              </a>
              {!n.listed && <span className="coin-warn">⚠ Unverified: anyone can copy a name. Check that the id is {id}.</span>}
            </div>
          )}
          {n?.lookalike && (
            <div className="coin-buy">
              <span className="coin-warn">⚠ Same name as a verified coin, but not that coin. Its id is {id}.</span>
            </div>
          )}
        </div>
      </section>

      <div className="coin-grid">
        <div className="left">
          <Boundary name="chart">
            <PriceChart sym={String(id)} ticker={pair ? pairTicker(m, id) : ticker} live={{ [unit]: livePx }} unit={unit} onUnit={setUnit} bookmark={bm} />
          </Boundary>

          <section className="card coin-stats">
            <div className="card-title">
              <span>The last hour</span>
              <span className="muted">{a ? `last trade ${ago(a.last, now)}` : known ? "no trades in the last hour" : ""}</span>
            </div>
            <div className="stat-grid">
              <Stat k="Volume" v={fmtVal(d, a?.v)} />
              <Stat k="Swaps" v={fmtInt(a?.n ?? 0)} />
              <Stat
                k="Bought / sold"
                v={
                  <span className="bs-wide">
                    <span className="bs" aria-hidden>
                      {a && a.b > 0 && <i className="b" style={{ width: `${(a.b / tot) * 100}%` }} />}
                      {a && a.s > 0 && <i className="s" style={{ width: `${(a.s / tot) * 100}%` }} />}
                    </span>
                    <span className="num">
                      <span className="up-glyph">▲</span> {fmtVal(d, a?.b ?? 0)} · <span className="down-glyph">▼</span> {fmtVal(d, a?.s ?? 0)}
                    </span>
                  </span>
                }
              />
              <Stat k={d.key === "ALGO" ? "Price in USD" : "Price in ALGO"} v={d.key === "ALGO" ? fmtPx(USD, a?.p) : priceAlgo != null && id !== ALGO ? `Ⱥ${fmtAmount(priceAlgo)}` : "—"} />
              <Stat k="Priced on a pool with" v={a?.d != null ? `${fmtAmount(a.d)} ALGO` : "—"} />
              <Stat k="Decimals" v={m ? String(m.decimals) : "—"} />
            </div>
            {!known && status === "live" && (
              <p className="muted coin-note">
                Nobody traded asset {id} on Tinyman, Pact or LiquiHog in the last hour. Its chart above still shows what we stored.
              </p>
            )}
          </section>

          <Boundary name="trades">
            <CoinTrades id={id} />
          </Boundary>
          <div ref={aboutSlot} className="coin-about-slot" />
        </div>
        <Boundary name="tape">
          <Tape />
        </Boundary>
      </div>
    </div>
  );
}

/** The change over a day in USD, or against the coin it's priced in. */
function dayChange(now: number | null, then: number | null | undefined, quote: { now: number | null; then: number | null | undefined } | null): number | null {
  if (now == null || !then) return null;
  if (!quote) return now / then - 1;
  return quote.now && quote.then ? now / then / (quote.now / quote.then) - 1 : null;
}

function Stat({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <div className="stat" title={title}>
      <span className="label">{k}</span>
      <span className="value num">{v}</span>
    </div>
  );
}
