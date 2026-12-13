"use client";

// The chat on screen (lib/chat.ts, adx/chat.py):
// - ChatPanel: the side panel on every page (Shell), collapsed to a tab on
//   the window's right edge above the bookmarks' one; only one of the two is
//   open at a time. Messages, and between them the chain's news (whale
//   trades, big ARBs, liquidations, donations), newest at the bottom.
//   $TICKER in a message is a chip with the coin's live price; an Algorand
//   address shows by name, as on the tape. Alt+C opens and closes it.
// - ChatButton: the header's "N watching live", which opens it.
// No links: the server refuses a message with one, so nothing here is ever
// made into a link to another site.

import Link from "next/link";
import { memo, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useBookmarks } from "@/lib/bookmarks";
import {
  type ChainLine, type ChatMsg, clearNotice, handleHue, MAX_CHARS, moderate, report, say,
  setChatEvents, setChatOpen, useChat,
} from "@/lib/chat";
import { coinHref } from "@/lib/coin";
import { chg, fmtPx, fmtVal, USD, useDenom, type Denom } from "@/lib/denom";
import { clock, fmtAmount, fmtInt, loraGroup } from "@/lib/format";
import { useLive } from "@/lib/store";
import type { Meta } from "@/lib/types";
import { Addr } from "./Addr";
import { AssetIcon, ticker } from "./AssetIcon";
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

/** "12 watching live": people with the page open right now; opens the chat. */
export function ChatButton({ online, bump }: { online: number; bump: boolean }) {
  const chat = useChat();
  return (
    <button
      className={`presence presence-btn ${bump ? "bump" : ""}`}
      onClick={() => setChatOpen(!chat.open)}
      title="People with this page open right now (you included). Click to chat with them."
      aria-expanded={chat.open}
    >
      <i aria-hidden />
      <b className="num">{fmtInt(online)}</b> watching live
      <span className="presence-chat">
        <ChatIcon />
        {chat.unread > 0 && !chat.open && <span className="chat-badge num">{chat.unread > 99 ? "99+" : chat.unread}</span>}
      </span>
    </button>
  );
}

// --- message text ---

const TOKEN = /\$([A-Za-z][A-Za-z0-9]{0,11})\b|\b([A-Z2-7]{58})\b/g;

function Body({ m }: { m: ChatMsg }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const x of m.txt.matchAll(TOKEN)) {
    const at = x.index ?? 0;
    const id = x[1] != null ? m.a?.[x[1]] : undefined;
    if (x[1] != null && id == null) continue; // a $word the server didn't read as a coin
    if (at > last) out.push(m.txt.slice(last, at));
    out.push(x[1] != null ? <Chip key={at} id={id!} label={`$${x[1]}`} /> : <Addr key={at} a={x[2]} />);
    last = at + x[0].length;
  }
  if (last < m.txt.length) out.push(m.txt.slice(last));
  return <>{out}</>;
}

/** A coin in a message: its icon, the ticker as typed, its live price and hour. */
const Chip = memo(function Chip({ id, label }: { id: number; label: string }) {
  const meta = useLive((s) => s.meta[id]);
  const sum = useLive((s) => s.assets[id]);
  const algo = useLive((s) => (id === 0 ? s.algo : null));
  const a = id === 0 ? algo : sum;
  const denom = useDenom();
  const d = denom.id === id ? USD : denom; // ALGO in ALGO is 1: say it in USD
  return (
    <Link className="chat-chip" href={coinHref(id)} title={meta ? `${meta.name} (ASA ${id})` : `ASA ${id}`}>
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

  if (!chat.open) {
    return (
      <button className="chat-tab" onClick={() => setChatOpen(true)} title="Chat (Alt+C)" aria-label="Open the chat" aria-expanded={false}>
        <ChatIcon />
        <span>Chat</span>
        {chat.unread > 0 && <b className="chat-badge num">{chat.unread > 99 ? "99+" : chat.unread}</b>}
      </button>
    );
  }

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
        : "Say something. $HOG shows its price";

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
