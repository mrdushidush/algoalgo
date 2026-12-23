"use client";

// The chat on screen (lib/chat.ts, adx/chat.py):
// - ChatPanel: the side panel on every page (Shell); only it or the
//   bookmarks' is open at a time. Messages, and between them the chain's
//   news (whale trades, big ARBs, liquidations, donations), newest at the
//   bottom. $TICKER in a message is a chip with the coin's live price: an
//   Algorand asset as the server read it, or a market on Hyperliquid
//   ($XRP, $NVDA, $SP500, and $BTC rather than an unlisted token named BTC).
//   An Algorand address shows by name, as on the tape. Alt+C opens and
//   closes it.
// - ChatTab: the panel collapsed, a tab on the window's right edge above the
//   bookmarks' one, in the accent color with how many are here. Someone
//   else's new line peeks out beside it for a few seconds; a browser that
//   never opened the chat gets a short intro there once a session.
// - ChatButton: the header's "N watching live · Chat", which opens it.
// No links: the server refuses a message with one, so nothing here is ever
// made into a link to another site.

import Link from "next/link";
import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBookmarks } from "@/lib/bookmarks";
import { fmtUnit } from "@/lib/chart/fmt";
import {
  type ChainLine, type ChatMsg, clearNotice, dismissIntro, dismissPeek, handleHue, MAX_CHARS, moderate,
  report, say, setChatEvents, setChatOpen, useChat,
} from "@/lib/chat";
import { coinHref } from "@/lib/coin";
import { chg, fmtPx, fmtVal, USD, useDenom, type Denom } from "@/lib/denom";
import { clock, fmtAmount, fmtInt, loraGroup } from "@/lib/format";
import { followCtx, marketByTicker, useTick, type HlMarket } from "@/lib/hl/client";
import { useHlMarketsWhen } from "@/lib/hl/hooks";
import { marketHref } from "@/lib/market";
import { useLive } from "@/lib/store";
import type { Meta } from "@/lib/types";
import { Addr } from "./Addr";
import { AssetIcon, ticker, TickerIcon } from "./AssetIcon";
import { Delta } from "./Delta";

const ico = { width: 16, height: 16, viewBox: "0 0 16 16", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true, fill: "none", stroke: "currentColor" };

export function ChatIcon() {
  return (
    <svg {...ico}>
      <path d="M2.5 4.5a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v4.5a2 2 0 0 1-2 2H7l-3 2.5v-2.5h0a2 2 0 0 1-1.5-2z" />
    </svg>
  );
}

function typing(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

// --- the header's button ---

const unreadText = (n: number) => (n > 99 ? "99+" : String(n));

/** "12 watching live · Chat": people with the page open right now; opens the chat. */
export function ChatButton({ online, bump }: { online: number; bump: boolean }) {
  const chat = useChat();
  return (
    <button
      className={`presence presence-btn ${bump ? "bump" : ""}`}
      onClick={() => setChatOpen(!chat.open)}
      title="People with this page open right now (you included). Click to chat with them (Alt+C)."
      aria-expanded={chat.open}
    >
      <i aria-hidden />
      <b className="num">{fmtInt(online)}</b> <span className="presence-label">watching live</span>
      <span className="presence-chat">
        <ChatIcon />
        Chat
        {chat.unread > 0 && !chat.open && <span className="chat-badge num">{unreadText(chat.unread)}</span>}
      </span>
    </button>
  );
}

// --- the collapsed panel ---

const PEEK_MS = 9000; // a new line shows beside the tab this long
const INTRO_DELAY_MS = 2500; // after the room answered
const INTRO_MS = 20000;
const INTRO_KEY = "adx.chat.intro"; // sessionStorage: the intro was shown in this tab

/** The chat collapsed to a tab on the window's right edge (Shell's edge-tabs). */
export function ChatTab() {
  const chat = useChat();
  const bmOpen = useBookmarks().open;
  const online = useLive((s) => s.social?.online ?? 0);
  const [intro, setIntro] = useState(false);
  const [peekOn, setPeekOn] = useState(false);

  // The intro: a browser that never opened the chat, once a tab session.
  useEffect(() => {
    if (chat.seen || chat.open || !chat.joined) return;
    try {
      if (sessionStorage.getItem(INTRO_KEY)) return;
    } catch {
      return;
    }
    const t = setTimeout(() => {
      try {
        sessionStorage.setItem(INTRO_KEY, "1");
      } catch {}
      setIntro(true);
    }, INTRO_DELAY_MS);
    return () => clearTimeout(t);
  }, [chat.seen, chat.open, chat.joined]);
  useEffect(() => {
    if (!intro) return;
    const t = setTimeout(() => setIntro(false), INTRO_MS);
    return () => clearTimeout(t);
  }, [intro]);

  // Someone else's new line, for a few seconds.
  const peekId = chat.peek?.id;
  useEffect(() => {
    setPeekOn(peekId != null);
    if (peekId == null) return;
    const t = setTimeout(() => setPeekOn(false), PEEK_MS);
    return () => clearTimeout(t);
  }, [peekId]);

  if (chat.open) return null;

  const showIntro = intro && !chat.seen;
  const peek = peekOn && chat.peek ? chat.peek : null;
  const last = chat.msgs.length ? chat.msgs[chat.msgs.length - 1] : null;
  const label = [
    "Open the live chat",
    online > 0 ? `${fmtInt(online)} here` : "",
    chat.unread > 0 ? `${chat.unread} new` : "",
  ].filter(Boolean).join(", ");

  return (
    <div className="chat-tab-wrap">
      <button
        className={`chat-tab${chat.unread > 0 ? " unread" : ""}`}
        onClick={() => setChatOpen(true)}
        title="Live chat (Alt+C)"
        aria-label={label}
        aria-expanded={false}
      >
        {online > 0 && (
          <span className="chat-tab-here num">
            <i aria-hidden />
            {fmtInt(online)}
          </span>
        )}
        <ChatIcon />
        <span className="chat-tab-label">Live chat</span>
        {chat.unread > 0 && <b className="chat-badge num">{unreadText(chat.unread)}</b>}
      </button>
      {!bmOpen && (peek || showIntro) && (
        <Peek
          m={peek ?? last}
          intro={!peek}
          online={online}
          onClose={() => {
            if (peek) dismissPeek();
            else {
              setIntro(false);
              dismissIntro();
            }
          }}
        />
      )}
    </div>
  );
}

/** Beside the tab: a new line, or (intro) the room's last one and how to join. */
function Peek({ m, intro, online, onClose }: { m: ChatMsg | null; intro: boolean; online: number; onClose: () => void }) {
  return (
    <div className={`chat-peek${intro ? " intro" : ""}`} role="status">
      <button className="chat-peek-body" onClick={() => setChatOpen(true)}>
        <span className="chat-peek-head">
          <i aria-hidden />
          {intro ? "Live chat" : "New in the chat"}
          {online > 0 && <span className="faint">· {fmtInt(online)} here</span>}
        </span>
        {m && (
          <span className="chat-peek-msg">
            <b className="chat-h" style={{ "--hue": handleHue(m.h) } as React.CSSProperties}>
              {m.h}
            </b>{" "}
            {m.txt}
          </span>
        )}
        {intro && (
          <span className="chat-peek-cta">
            {m ? "Everyone on AlgoAlgo, live. Join in →" : "Everyone on AlgoAlgo, live. Say gm →"}
          </span>
        )}
      </button>
      <button className="chat-peek-x" onClick={onClose} aria-label={intro ? "Dismiss the chat's intro" : "Dismiss"} title="Dismiss">
        ×
      </button>
    </div>
  );
}

// --- message text ---

const TOKEN = /\$([A-Za-z][A-Za-z0-9]{0,11})\b|\b([A-Z2-7]{58})\b/g;
/** Chips in one message at most, as many as the server reads (adx/chat.py MENTIONS). */
const MENTIONS = 6;

function Body({ m }: { m: ChatMsg }) {
  // A $word the server read as no asset, or as an unlisted one, may be a
  // market on Hyperliquid: its list is asked for only then.
  const outside = useMemo(
    () => [...m.txt.matchAll(TOKEN)].some((x) => x[1] != null && (m.a?.[x[1]] == null || !!m.u?.includes(x[1]))),
    [m],
  );
  const hl = useHlMarketsWhen(outside);
  const out: ReactNode[] = [];
  let last = 0;
  let chips = 0;
  for (const x of m.txt.matchAll(TOKEN)) {
    const at = x.index ?? 0;
    let node: ReactNode;
    if (x[1] != null) {
      if (chips >= MENTIONS) continue;
      const tok = x[1];
      const id = m.a?.[tok];
      const vouched = id != null && !m.u?.includes(tok);
      // An unlisted asset waits for Hyperliquid's list, and gives way to a market there.
      const mk = !vouched && hl ? marketByTicker(hl, tok) : null;
      if (mk) node = <HlChip key={at} m={mk.m} scale={mk.scale} label={`$${tok}`} />;
      else if (id != null && (vouched || hl != null)) node = <Chip key={at} id={id} label={`$${tok}`} />;
      else continue; // not a coin, or not known yet
      chips++;
    } else {
      node = <Addr key={at} a={x[2]} />;
    }
    if (at > last) out.push(m.txt.slice(last, at));
    out.push(node);
    last = at + x[0].length;
  }
  if (last < m.txt.length) out.push(m.txt.slice(last));
  return <>{out}</>;
}

/** A market outside Algorand: Hyperliquid's, its live price (in USD, as on
 * its page; a kBONK is 1,000 BONK) and 24h change. */
const HlChip = memo(function HlChip({ m, scale, label }: { m: HlMarket; scale: number; label: string }) {
  useEffect(() => followCtx(m.coin), [m.coin]);
  const t = useTick(m.coin);
  const px = t?.px != null ? t.px * scale : null;
  const c = t?.px != null && t.prev ? t.px / t.prev - 1 : null;
  const name = m.name.replace(/, per 1,000$/, "");
  return (
    <Link prefetch={false} className="chat-chip" href={marketHref(m.key)} title={`${name} on Hyperliquid: price and 24h change`}>
      <TickerIcon ticker={m.ticker} size={14} />
      <b>{label}</b>
      {px != null && <span className="num">{fmtUnit("usd", px)}</span>}
      {c != null && <Delta c={c} />}
    </Link>
  );
});

/** A coin in a message: its icon, the ticker as typed, its live price and hour. */
const Chip = memo(function Chip({ id, label }: { id: number; label: string }) {
  const meta = useLive((s) => s.meta[id]);
  const sum = useLive((s) => s.assets[id]);
  const algo = useLive((s) => (id === 0 ? s.algo : null));
  const a = id === 0 ? algo : sum;
  const denom = useDenom();
  const d = denom.id === id ? USD : denom; // ALGO in ALGO is 1: say it in USD
  return (
    <Link prefetch={false} className="chat-chip" href={coinHref(id)} title={meta ? `${meta.name} (ASA ${id})` : `ASA ${id}`}>
      <AssetIcon meta={meta} id={id} size={14} />
      <b>{label}</b>
      {a?.p != null && <span className="num">{fmtPx(d, a.p)}</span>}
      {a?.c1h != null && <Delta c={chg(d, a.c1h)} />}
    </Link>
  );
});

// --- rows ---

const Msg = memo(function Msg({ m, mine, mod, reported }: { m: ChatMsg; mine: boolean; mod: boolean; reported: boolean }) {
  const [menu, setMenu] = useState(false);
  const when = new Date(m.ts * 1000);
  return (
    <div className={`chat-msg${mine ? " mine" : ""}${m.mod ? " by-mod" : ""}`}>
      <div className="chat-meta">
        <span className="chat-h" style={{ "--hue": handleHue(m.h) } as React.CSSProperties}>
          {m.h}
        </span>
        {m.mod && <span className="tag chat-mod-tag">MOD</span>}
        {mine && <span className="faint">(you)</span>}
        <span className="chat-time num faint" title={when.toLocaleString()}>
          {clock(m.ts)}
        </span>
        {!mine && !m.mod && (
          <span className="chat-acts">
            {mod ? (
              <button className="chat-act" onClick={() => setMenu(!menu)} aria-expanded={menu} title="Moderate">
                ⋯
              </button>
            ) : (
              <button
                className="chat-act"
                disabled={reported}
                onClick={() => report(m.id)}
                title={reported ? "Reported. Three reports hide a message." : "Report: three reports hide a message for everyone"}
                aria-label="Report this message"
              >
                {reported ? "✓" : "⚑"}
              </button>
            )}
          </span>
        )}
      </div>
      {menu && (
        <div className="chat-menu" role="menu" onClick={() => setMenu(false)}>
          <button role="menuitem" onClick={() => moderate("hide", m.id)}>Hide</button>
          <button role="menuitem" onClick={() => moderate("mute", m.id, 1)}>Mute 1 h</button>
          <button role="menuitem" onClick={() => moderate("mute", m.id, 24)}>Mute 24 h</button>
          <button role="menuitem" className="bad" onClick={() => moderate("ban", m.id)}>Ban</button>
          <button role="menuitem" onClick={() => moderate("unmute", m.id)}>Unmute</button>
        </div>
      )}
      <div className="chat-txt">
        <Body m={m} />
      </div>
    </div>
  );
});

const Chain = memo(function Chain({ c, meta, d }: { c: ChainLine; meta: Record<number, Meta>; d: Denom }) {
  let glyph = "•";
  let what: ReactNode = null;
  let href: string | null = null;
  const t = c.trade;
  const e = c.event;
  if (t) {
    href = loraGroup(t.r, t.group);
    if (t.side === "arb") {
      glyph = "⚡";
      what = (
        <>
          ARB {t.path.map((a) => ticker(meta, a)).join(" → ")} <b className="num">+{fmtVal(d, t.profitUsd ?? 0)}</b>
        </>
      );
    } else {
      const amt = t.base === t.out[0] ? t.out[1] : t.in[1];
      glyph = "🐋";
      what = (
        <>
          <span className={t.side === "buy" ? "up-glyph" : "down-glyph"}>{t.side === "buy" ? "bought" : "sold"}</span>{" "}
          <span className="num">{fmtAmount(amt)}</span> <Chip id={t.base} label={ticker(meta, t.base)} />{" "}
          <b className="num">{fmtVal(d, t.usd)}</b>
        </>
      );
    }
  } else if (e) {
    href = loraGroup(e.r, e.group);
    const amount = (
      <>
        <span className="num">{fmtAmount(e.amount)}</span> <Chip id={e.asset} label={ticker(meta, e.asset)} />
      </>
    );
    if (e.kind === "liquidation") {
      glyph = "🔨";
      what = <>Folks liquidation, {e.loan} loan <b className="num">{fmtVal(d, e.usd)}</b></>;
    } else if (e.kind === "donation") {
      glyph = "💚";
      what = <>Donation: {amount}. Thank you!</>;
    } else if (e.kind === "transfer") {
      glyph = "↗";
      what = <>{amount} moved <b className="num">{fmtVal(d, e.usd)}</b></>;
    } else {
      glyph = e.kind === "mint" ? "＋" : "－";
      what = <>xALGO {e.kind === "mint" ? "stake" : "unstake"}: {amount} <b className="num">{fmtVal(d, e.usd)}</b></>;
    }
  }
  return (
    <div className="chat-chain">
      <span className="chat-chain-g" aria-hidden>
        {glyph}
      </span>
      <span className="chat-chain-what">{what}</span>
      <span className="chat-time num faint">{clock(c.ts)}</span>
      {href && (
        <a className="chat-chain-lora" href={href} target="_blank" rel="noreferrer" title="Open it on Lora" aria-label="Open it on Lora">
          ↗
        </a>
      )}
    </div>
  );
});

// --- the panel ---

type Item = { k: string; ts: number; m?: ChatMsg; c?: ChainLine };

export function ChatPanel() {
  const chat = useChat();
  const bm = useBookmarks();
  const online = useLive((s) => s.social?.online ?? 0);
  const status = useLive((s) => s.status);
  const meta = useLive((s) => s.meta);
  const d = useDenom();
  const [text, setText] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [stuck, setStuck] = useState(true); // scrolled to the bottom
  const [missed, setMissed] = useState(0);

  // One side panel at a time: bookmarks opening closes the chat.
  useEffect(() => {
    if (bm.open && chat.open) setChatOpen(false);
  }, [bm.open]); // only when the bookmarks open, not when the chat does

  // Alt+C, anywhere but in a text field.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target) || !e.altKey || e.ctrlKey || e.metaKey || e.code !== "KeyC") return;
      e.preventDefault();
      setChatOpen(!document.documentElement.dataset.chat);
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  // A refused line comes back into the box, unless something new was typed.
  const notice = chat.notice;
  useEffect(() => {
    if (notice?.kind === "err" && notice.text) setText((t) => (t ? t : notice.text!));
    if (!notice) return;
    const t = setTimeout(clearNotice, notice.kind === "err" ? 8000 : 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const items: Item[] = [
    ...chat.msgs.map((m) => ({ k: `m${m.id}`, ts: m.ts, m })),
    ...(chat.events ? chat.chain.map((c) => ({ k: c.key, ts: c.ts, c })) : []),
  ].sort((a, b) => a.ts - b.ts);
  const lastKey = items.length ? items[items.length - 1].k : "";

  // Kept at the bottom while it's there; opened, it starts there.
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const opened = chat.open && !wasOpen.current;
    wasOpen.current = chat.open;
    const el = list.current;
    if (!el) return;
    if (stuck || opened) {
      el.scrollTop = el.scrollHeight;
      if (opened) {
        setStuck(true);
        setMissed(0);
      }
    } else setMissed((n) => n + 1);
  }, [lastKey, chat.open]); // a new last item, or the panel opening

  if (!chat.open) return null; // ChatTab stands for it

  const muted = chat.muted != null && (chat.muted === 0 || chat.muted * 1000 > Date.now());
  const offline = status === "offline" || status === "connecting" || !chat.joined;
  const blocked = offline || !chat.can || muted;
  const placeholder = offline
    ? "Connecting…"
    : !chat.can
      ? "Too many new visitors from your network today"
      : muted
        ? chat.muted === 0
          ? "A moderator muted you"
          : `You can post again at ${clock(chat.muted!)}`
        : "Say gm. $HOG or $BTC: a live price";

  const send = () => {
    if (blocked) return;
    if (say(text)) {
      setText("");
      setStuck(true);
    } else if (text.trim().startsWith("/mod")) setText("");
  };

  return (
    <>
      <div className="bm-scrim chat-scrim" onClick={() => setChatOpen(false)} aria-hidden />
      <aside className="bm-panel chat-panel" aria-label="Chat">
        <div className="bm-head">
          <ChatIcon />
          <b>Chat</b>
          <span className="chat-online">
            <i aria-hidden /> {fmtInt(online)} here
          </span>
          <span className="spacer" />
          <button
            className={`bm-icon-btn chat-ev-btn${chat.events ? " on" : ""}`}
            onClick={() => setChatEvents(!chat.events)}
            aria-pressed={chat.events}
            title={chat.events ? "Hide the chain's news (whales, ARBs, liquidations)" : "Show the chain's news (whales, ARBs, liquidations)"}
          >
            🐋
          </button>
          <button className="bm-icon-btn" onClick={() => setChatOpen(false)} title="Collapse (Alt+C)" aria-label="Collapse the chat" aria-expanded>
            <svg {...ico}>
              <path d="M6 3.5L10.5 8 6 12.5" />
            </svg>
          </button>
        </div>

        <div
          className="chat-list"
          ref={list}
          role="log"
          aria-live="polite"
          onScroll={(e) => {
            const el = e.currentTarget;
            const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            if (bottom !== stuck) setStuck(bottom);
            if (bottom) setMissed(0);
          }}
        >
          {!items.length && (
            <div className="chat-empty faint">
              {offline ? "Connecting to the room…" : "Nobody has said anything yet. Say gm: everyone on AlgoAlgo sees it live."}
            </div>
          )}
          {items.map((it) =>
            it.m ? (
              <Msg key={it.k} m={it.m} mine={it.m.h === chat.you} mod={chat.mod} reported={chat.reported.has(it.m.id)} />
            ) : (
              <Chain key={it.k} c={it.c!} meta={meta} d={d} />
            ),
          )}
          {!stuck && missed > 0 && (
            <button
              className="chat-more"
              onClick={() => {
                const el = list.current;
                if (el) el.scrollTop = el.scrollHeight;
                setStuck(true);
                setMissed(0);
              }}
            >
              New messages ↓
            </button>
          )}
        </div>

        <form
          className="chat-form"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <input
            ref={input}
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={MAX_CHARS}
            placeholder={placeholder}
            disabled={blocked}
            aria-label="Message"
            autoComplete="off"
            enterKeyHint="send"
          />
          <button className="chat-send" type="submit" disabled={blocked || !text.trim()} aria-label="Send">
            <svg {...ico}>
              <path d="M2.5 8h10M8.5 3.5L13 8l-4.5 4.5" />
            </svg>
          </button>
        </form>
        {notice ? (
          <div className={`chat-notice ${notice.kind}`} role="status">
            {notice.msg}
          </div>
        ) : text.length > MAX_CHARS - 40 ? (
          <div className="chat-notice faint num">{MAX_CHARS - text.length} left</div>
        ) : null}
        <div className="bm-foot faint chat-foot">
          {chat.you ? (
            <>
              You are <b className="chat-h" style={{ "--hue": handleHue(chat.you) } as React.CSSProperties}>{chat.you}</b>
              {chat.mod && <span className="tag chat-mod-tag">MOD</span>}.{" "}
            </>
          ) : null}
          Anonymous, no links. Three reports hide a message. Messages are kept 30 days.
        </div>
      </aside>
    </>
  );
}
