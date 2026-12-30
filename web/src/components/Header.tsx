"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { chg, fmtPx, sparkIn, USD, useDenom } from "@/lib/denom";
import { fmtInt } from "@/lib/format";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { unlockAudio } from "@/lib/sound";
import { useLive } from "@/lib/store";
import { useTween } from "@/lib/tween";
import { Delta } from "./Delta";
import { Sparkline } from "./Sparkline";
import { AssetIcon } from "./AssetIcon";
import { DenomSwitch } from "./FocusBar";
import { SearchButton } from "./SearchButton";
import { SectionBar, type PageSection } from "./SectionTabs";
import { Presence } from "./Social";
import { SupportButton } from "./Support";

function useFlash(value: number | null) {
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState("");
  useEffect(() => {
    if (value != null && prev.current != null && value !== prev.current) {
      setFlash(value > prev.current ? "flash-up" : "flash-down");
      const t = setTimeout(() => setFlash(""), 60);
      prev.current = value;
      return () => clearTimeout(t);
    }
    prev.current = value;
  }, [value]);
  return flash;
}

const STATUS_TEXT = {
  connecting: "connecting",
  warming: "catching up",
  live: "live",
  offline: "reconnecting",
};

export function Header({ section }: { section: PageSection }) {
  const algoUsd = useLive((s) => s.algoUsd);
  const algo = useLive((s) => s.algo);
  const round = useLive((s) => s.round);
  const status = useLive((s) => s.status);
  const meta = useLive((s) => s.meta);
  // ALGO in the chosen currency; in ALGO itself that's 1, so USD then.
  const picked = useDenom();
  const d = picked.key === "ALGO" ? USD : picked;
  const flash = useFlash(algoUsd);
  const shown = useTween(algoUsd, 600);
  const [beat, setBeat] = useState(false);
  const head = useRef<HTMLElement>(null);
  const [compact, setCompact] = useState(false);
  // Phones: the controls row hides behind a button (globals.css).
  const [ctl, setCtl] = useState(false);

  // Scrolled down, the section tabs drop their live lines (hysteresis, so
  // the shorter header can't flip it back).
  useEffect(() => {
    const on = () => setCompact((c) => (c ? window.scrollY > 60 : window.scrollY > 180));
    on();
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, []);

  // The phone's settings fold away once the page scrolls on, as a menu would.
  useEffect(() => {
    if (!ctl) return;
    const from = window.scrollY;
    const on = () => {
      if (Math.abs(window.scrollY - from) > 80) setCtl(false);
    };
    window.addEventListener("scroll", on, { passive: true });
    return () => window.removeEventListener("scroll", on);
  }, [ctl]);

  // The header's height, for what sticks under it (the tapes, side lists).
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    const set = () => document.documentElement.style.setProperty("--head-h", `${Math.round(el.getBoundingClientRect().height)}px`);
    const ro = new ResizeObserver(set);
    ro.observe(el);
    set();
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!round) return;
    setBeat(true);
    const t = setTimeout(() => setBeat(false), 700);
    return () => clearTimeout(t);
  }, [round]);

  return (
    <header className={`header ${compact ? "compact" : ""}${ctl ? " ctl-open" : ""}`} ref={head}>
      <div className="header-row">
        <Link href="/" className="brand" title="Home: the whole market, live">
          <BrandMark beat={beat} />
          <span className="brand-word">AlgoAlgo</span> <span className="tag live-tag">LIVE</span>
        </Link>
        <div className="algo-hero">
          <AssetIcon meta={meta[0]} id={0} size={34} className="algo-logo" />
          <div>
            <div className="label">ALGO{d.key !== "USD" ? ` in ${d.key}` : ""}</div>
            <div className={`algo-price num ${flash}`}>{shown ? fmtPx(d, shown) : "—"}</div>
          </div>
          <div className="algo-chg">
            <Delta c={chg(d, algo?.c1h)} digits={2} />
            <span className="muted" style={{ fontSize: 11 }}>1h</span>
          </div>
          {algo && (
            <span className="algo-spark">
              <Sparkline values={sparkIn(d, algo.spark)} width={120} height={34} />
            </span>
          )}
        </div>
        <button
          className="ctl-btn"
          aria-expanded={ctl}
          aria-controls="header-controls"
          onClick={() => setCtl((v) => !v)}
          title={section === "algo" ? "Filters, currency, sound and theme" : "Theme and data source"}
          aria-label={ctl ? "Hide the settings" : "Settings"}
        >
          <SlidersIcon />
        </button>
        <SearchButton />
        <Presence />
        <div className="round-box">
          <span className="label">Round</span>
          <span className="round-num num">
            <span key={round}>{round ? fmtInt(round) : "—"}</span>
          </span>
        </div>
        <span className={`status ${status}`}>
          <i /> {STATUS_TEXT[status]}
        </span>
        <SupportButton />
      </div>
      <SectionBar section={section} />
      <Controls hl={section !== "algo"} />
      <div className="next-block" title="Time to the next block (~2.8 s a round)">
        {status === "live" && <div className="fill" key={round} />}
      </div>
    </header>
  );
}

/** The phone header's settings button: three sliders. */
function SlidersIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
      <path d="M2 4h7M12 4h2M2 8h2M7 8h7M2 12h8M13 12h1" />
      <circle cx="10.5" cy="4" r="1.5" />
      <circle cx="5.5" cy="8" r="1.5" />
      <circle cx="11.5" cy="12" r="1.5" />
    </svg>
  );
}

/** Our mark: a phosphor pulse line in a terminal frame with HUD corners;
 *  it jumps on every block. */
function BrandMark({ beat }: { beat: boolean }) {
  return (
    <svg className={`brand-mark ${beat ? "beat" : ""}`} width="30" height="30" viewBox="0 0 30 30" aria-hidden>
      <rect x="0.5" y="0.5" width="29" height="29" rx="3" fill="var(--surface)" stroke="color-mix(in srgb, var(--accent) 40%, transparent)" />
      <path d="M1 8V1h7M29 22v7h-7" fill="none" stroke="var(--accent)" strokeWidth="1.6" />
      <path
        className="brand-pulse"
        d="M4 16h5l2.2-4.5 3.4 10 3.2-13 2.4 7.5H26"
        fill="none"
        stroke="var(--accent)"
        strokeWidth="2.2"
        strokeLinecap="square"
        strokeLinejoin="miter"
      />
    </svg>
  );
}

function Controls({ hl }: { hl: boolean }) {
  const p = usePrefs();
  const theme = (
    <button className="chip" onClick={() => setPrefs({ theme: p.theme === "dark" ? "light" : "dark" })}>
      {p.theme === "dark" ? "☾ Dark" : "☀ Light"}
    </button>
  );
  if (hl) {
    return (
      <div className="controls" id="header-controls" style={{ paddingBottom: 10 }}>
        <span className="muted hl-note">
          <span className="hl-what">Perpetual futures on Hyperliquid, traded around the clock · </span>
          <a className="link" href="https://hyperliquid.xyz" target="_blank" rel="noreferrer" title="Prices and candles from Hyperliquid's public API">
            Data: Hyperliquid
          </a>
        </span>
        <span className="spacer" />
        {theme}
        <SupportButton className="chip support-chip" />
      </div>
    );
  }
  return (
    <div className="controls" id="header-controls" style={{ paddingBottom: 10 }}>
      <div className="seg" role="group" aria-label="Who">
        <button aria-pressed={!p.hideBots} onClick={() => setPrefs({ hideBots: false })}>Everyone</button>
        <button aria-pressed={p.hideBots} onClick={() => setPrefs({ hideBots: true })}>Hide bots</button>
      </div>
      <div className="seg" role="group" aria-label="Minimum size">
        {[0, 10, 100, 1000].map((v) => (
          <button key={v} aria-pressed={p.minUsd === v} onClick={() => setPrefs({ minUsd: v })}>
            {v === 0 ? "Any size" : `≥ $${v >= 1000 ? `${v / 1000}k` : v}`}
          </button>
        ))}
      </div>
      <button
        className="chip"
        aria-pressed={p.events}
        onClick={() => setPrefs({ events: !p.events })}
        title="Big transfers, Folks liquidations and xALGO stakes, between the trades"
      >
        {p.events ? "↗ Transfers & more" : "Trades only"}
      </button>
      <span className="spacer" />
      <DenomSwitch />
      <button
        className="chip"
        onClick={() => {
          if (!p.sound) unlockAudio();
          setPrefs({ sound: !p.sound });
        }}
        aria-pressed={p.sound}
      >
        {p.sound ? "🔊 Sound on" : "🔇 Sound off"}
      </button>
      {theme}
      <SupportButton className="chip support-chip" />
    </div>
  );
}

export type { PageSection };
