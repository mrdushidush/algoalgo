"use client";

// The platform's sections as big tabs under the header: Algorand's DEXes
// (this site's own feed), then Hyperliquid's crypto, stocks and metals. Each
// shows something live to come for: swaps in the last hour, Bitcoin, the
// S&P 500, gold. The three Hyperliquid prices are followed once the page has
// settled (1.5 s), one small stream each (activeAssetCtx, ~1 message a
// second), so every page talks to Hyperliquid from then on.

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { type ReactNode, Suspense, useEffect, useRef, useState } from "react";
import { fmtUnit } from "@/lib/chart/fmt";
import { fmtInt } from "@/lib/format";
import { describeCoin, followCtx, useTick } from "@/lib/hl/client";
import { sectionOf, type SectionKey } from "@/lib/hl/sections";
import { hlCoin, isHl, parseMarket } from "@/lib/market";
import { useLive } from "@/lib/store";
import { AssetIcon } from "./AssetIcon";
import { Delta } from "./Delta";

/** The page a Shell is on: "algo" (home, /coin), a Hyperliquid section's own
 * page, or "market" (/market, whose section its market says). */
export type PageSection = "algo" | SectionKey | "market";
type TabKey = "algo" | SectionKey;

// The new sections wear a NEW badge for their first weeks.
const NEW_UNTIL = Date.UTC(2027, 0, 15);

// `short`: the name in a phone's bottom bar (PhoneNav.tsx).
const TABS: { key: TabKey; label: string; short: string; href: string; title: string }[] = [
  { key: "algo", label: "Algo ASAs", short: "ASAs", href: "/", title: "Algorand's DEXes, live: every swap as it lands" },
  { key: "crypto", label: "Crypto", short: "Crypto", href: "/crypto", title: "Bitcoin, Ethereum and the largest coins, live" },
  { key: "stonks", label: "Stonks", short: "Stonks", href: "/stonks", title: "The S&P 500, the Nasdaq-100 and the largest US stocks, around the clock" },
  { key: "metals", label: "Metals", short: "Metals", href: "/metals", title: "Gold, silver, copper and more, around the clock" },
];

/** Each Hyperliquid section's headline market. */
const LEAD: Record<SectionKey, { coin: string; name: string; dollars: boolean }> = {
  crypto: { coin: "BTC", name: "BTC", dollars: true },
  stonks: { coin: "xyz:SP500", name: "S&P 500", dollars: false },
  metals: { coin: "xyz:GOLD", name: "Gold", dollars: true },
};

export function SectionBar({ section }: { section: PageSection }) {
  return <WithActive section={section} render={(active) => <Tabs active={active} />} />;
}

/** The sections as a phone's bottom bar's first items: each one's mark and short name. */
export function SectionLinks({ section }: { section: PageSection }) {
  return (
    <WithActive
      section={section}
      render={(active) =>
        TABS.map((t) => (
          <Link key={t.key} href={t.href} className={`pn-item sec-${t.key}`} title={t.title} aria-current={t.key === active ? "page" : undefined}>
            <SectionIcon k={t.key} />
            <span className="pn-label">{t.short}</span>
          </Link>
        ))
      }
    />
  );
}

/** The page's own tab; on /market, read from its URL. */
function WithActive({ section, render }: { section: PageSection; render: (active: TabKey | null) => ReactNode }) {
  if (section === "market") {
    return (
      <Suspense fallback={render(null)}>
        <MarketActive render={render} />
      </Suspense>
    );
  }
  return render(section);
}

/** On /market: the section the market in the URL belongs to. */
function MarketActive({ render }: { render: (active: TabKey | null) => ReactNode }) {
  const sym = parseMarket(useSearchParams().get("s"));
  const m = sym != null && isHl(sym) ? describeCoin(hlCoin(sym)) : null;
  return render(m ? sectionOf(m)?.key ?? null : null);
}

function Tabs({ active }: { active: TabKey | null }) {
  const [follow, setFollow] = useState(false);
  const [fresh, setFresh] = useState(false);
  useEffect(() => {
    setFresh(Date.now() < NEW_UNTIL);
    const t = setTimeout(() => setFollow(true), 1500);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!follow) return;
    const offs = Object.values(LEAD).map((l) => followCtx(l.coin));
    return () => offs.forEach((off) => off());
  }, [follow]);

  // On a phone the row scrolls sideways: keep the current tab in it as the
  // tabs widen with their live lines, until the visitor scrolls it.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    let touched = false;
    const center = () => {
      const cur = el.querySelector<HTMLElement>('[aria-current="page"]');
      if (touched || !cur || el.scrollWidth <= el.clientWidth) return;
      el.scrollLeft = cur.offsetLeft - el.offsetLeft - (el.clientWidth - cur.offsetWidth) / 2;
    };
    const ro = new ResizeObserver(center);
    for (const c of Array.from(el.children)) ro.observe(c);
    const touch = () => void (touched = true);
    el.addEventListener("pointerdown", touch);
    el.addEventListener("wheel", touch, { passive: true });
    center();
    return () => {
      ro.disconnect();
      el.removeEventListener("pointerdown", touch);
      el.removeEventListener("wheel", touch);
    };
  }, [active]);

  return (
    <nav className="sections" aria-label="Markets" ref={nav}>
      {TABS.map((t) => (
        <Link key={t.key} href={t.href} className={`sec-tab sec-${t.key}`} title={t.title} aria-current={t.key === active ? "page" : undefined}>
          <SectionIcon k={t.key} />
          <span className="sec-txt">
            <span className="sec-name">
              {t.label}
              {fresh && t.key !== "algo" && <span className="sec-new">NEW</span>}
            </span>
            {t.key === "algo" ? <AlgoLead /> : <HlLead k={t.key} />}
          </span>
        </Link>
      ))}
    </nav>
  );
}

function AlgoLead() {
  const swaps = useLive((s) => s.totals?.swaps);
  return <span className="sec-live">{swaps != null ? `${fmtInt(swaps)} swaps, last hour` : "Tinyman, Pact, LiquiHog, live"}</span>;
}

function HlLead({ k }: { k: SectionKey }) {
  const l = LEAD[k];
  const t = useTick(l.coin);
  if (t?.px == null) return <span className="sec-live">{TABS.find((x) => x.key === k)!.title.split(",")[0]}</span>;
  const px = l.dollars ? fmtUnit("usd", t.px) : t.px.toLocaleString("en-US", { maximumFractionDigits: 0 });
  return (
    <span className="sec-live">
      <span className="sec-lead">
        {l.name} <span className="num">{px}</span>
      </span>{" "}
      <Delta c={t.prev ? t.px / t.prev - 1 : null} digits={1} />
    </span>
  );
}

/** Each section's mark: Algorand's logo, ₿, a rising line, a gold bar. */
function SectionIcon({ k }: { k: TabKey }) {
  const meta = useLive((s) => s.meta[0]);
  if (k === "algo") {
    return (
      <span className="sec-ico" aria-hidden>
        <AssetIcon meta={meta} id={0} size={22} />
      </span>
    );
  }
  return (
    <span className="sec-ico" aria-hidden>
      {k === "crypto" && <b>₿</b>}
      {k === "stonks" && (
        <svg width="20" height="20" viewBox="0 0 20 20">
          <path d="M2.5 14.5 7.5 9.5l3.5 3 6.5-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M13 5.5h4.5V10" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      {k === "metals" && (
        <svg width="22" height="20" viewBox="0 0 22 20">
          <path d="M5.5 7h11l3 8h-17z" fill="currentColor" fillOpacity="0.95" />
          <path d="M7.5 3h7l1.6 3h-10.2z" fill="currentColor" fillOpacity="0.7" />
        </svg>
      )}
    </span>
  );
}
