"use client";

// The chat (adx/chat.py): one room for the whole site, on the live socket
// (lib/store.ts). This keeps the room's messages, who we are in it, the
// panel's state, and the chain lines that run in the flow between messages:
// whale trades, big ARBs, Folks liquidations, donations and huge transfers,
// from the same feed as the tape (components/Chat.tsx draws them).
//
// Anonymous: the server names us from our visitor id (lib/visitor.ts), as a
// handle like "calm-otter-3f2a". A moderator types "/mod <key>" once; the key
// stays in this browser and signs the socket in on every reconnect.

import { useSyncExternalStore } from "react";
import { getBookmarks, setPanelOpen as setBookmarksOpen } from "./bookmarks";
import { type ChatEvent, live } from "./store";
import type { ChainEvent, Snapshot, Trade } from "./types";

export type ChatMsg = {
  id: number;
  ts: number;
  h: string; // the poster's handle
  txt: string;
  a?: Record<string, number>; // $TICKER as typed -> asset id, read by the server
  u?: string[]; // those of them read as an unlisted asset: a Hyperliquid market of the ticker goes first
  mod?: boolean;
};

export type ChainLine = { key: string; ts: number; trade?: Trade; event?: ChainEvent };

export type ChatState = {
  open: boolean; // the panel
  events: boolean; // chain lines in the flow
  msgs: ChatMsg[]; // oldest first
  chain: ChainLine[]; // oldest first
  joined: boolean; // the server answered our hello with the room
  you: string | null;
  can: boolean; // may post (false past our network's daily cap of new visitors)
  mod: boolean;
  muted: number | null; // null: not muted; 0: for good; else until (unix s)
  unread: number; // others' messages since the panel was last seen
  notice: { kind: "err" | "ok"; why: string; msg: string; text?: string; at: number } | null;
  reported: ReadonlySet<number>;
  seen: boolean; // this browser opened the chat once (or waved its intro away)
  peek: ChatMsg | null; // someone else's newest line while the panel is closed
};

export const MAX_CHARS = 280;
const MAX_MSGS = 300;
const MAX_CHAIN = 60;
const KEY = "adx.chat";
const MOD_KEY = "adx.chatmod";
// What counts as news in the room.
const ARB_MIN_USD = 25;
const MOVE_MIN_USD = 50_000;

const DEFAULTS: ChatState = {
  open: false,
  events: true,
  msgs: [],
  chain: [],
  joined: false,
  you: null,
  can: true,
  mod: false,
  muted: null,
  unread: 0,
  notice: null,
  reported: new Set(),
  seen: true, // until this browser's own is read: no intro on the server's render
  peek: null,
};

let state: ChatState = DEFAULTS;
const listeners = new Set<() => void>();
let started = false;
let modPending = false; // a key was sent and not yet confirmed
let lastSent: string | null = null; // put back in the box if the server refuses it
let quiet = false; // a peek was waved away: no more in this tab

function set(patch: Partial<ChatState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function savePanel() {
  try {
    localStorage.setItem(KEY, JSON.stringify({ open: state.open, events: state.events, seen: state.seen }));
  } catch {}
}

/** A phone, where the chat covers the page (globals.css's phone rules). */
const PHONE = "(max-width: 640px), (max-height: 500px) and (pointer: coarse)";

function loadPanel() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || "{}");
    state = {
      ...state,
      // On a phone a reload starts on the page, not on the chat over it.
      open: raw.open === true && !getBookmarks().open && !matchMedia(PHONE).matches,
      events: raw.events !== false,
      // Saved before "seen" was: an "open" there means the panel was used.
      seen: raw.seen === true || typeof raw.open === "boolean",
    };
  } catch {}
}

function modKey(): string | null {
  try {
    return localStorage.getItem(MOD_KEY);
  } catch {
    return null;
  }
}

/** Whether a trade or chain event is news for the room. */
export function newsTrade(t: Trade): boolean {
  if (t.side === "arb") return (t.profitUsd ?? 0) >= ARB_MIN_USD;
  return !t.bot && t.tier >= 4;
}

export function newsEvent(e: ChainEvent): boolean {
  if (e.kind === "liquidation" || e.kind === "donation") return true;
  return (e.usd ?? 0) >= MOVE_MIN_USD;
}

function addChain(lines: ChainLine[]) {
  if (!lines.length) return;
  const have = new Set(state.chain.map((c) => c.key));
  const fresh = lines.filter((c) => !have.has(c.key));
  if (!fresh.length) return;
  const chain = [...state.chain, ...fresh].sort((a, b) => a.ts - b.ts).slice(-MAX_CHAIN);
  set({ chain });
}

const tradeLine = (t: Trade): ChainLine => ({ key: `t${t.id}`, ts: t.ts, trade: t });
const eventLine = (e: ChainEvent): ChainLine => ({ key: `e${e.id}`, ts: e.ts, event: e });

function onSnapshot(s: Snapshot) {
  addChain([
    ...s.trades.filter(newsTrade).map(tradeLine),
    ...(s.events ?? []).filter(newsEvent).map(eventLine),
  ]);
}

function visible(): boolean {
  return state.open && typeof document !== "undefined" && document.visibilityState === "visible";
}

function onChat(e: ChatEvent) {
  switch (e.t) {
    case "chat-me": {
      set({
        joined: true,
        you: (e.you as string) ?? null,
        can: e.can !== false,
        mod: e.mod === true,
        muted: (e.muted as number | null) ?? null,
        msgs: ((e.msgs as ChatMsg[]) ?? []).slice(-MAX_MSGS),
      });
      const key = modKey();
      if (key && !state.mod) {
        modPending = true;
        live.chat({ t: "chat-mod", op: "auth", key });
      }
      break;
    }
    case "chat": {
      const m = e.m as ChatMsg;
      if (state.msgs.some((x) => x.id === m.id)) break;
      const mine = m.h === state.you;
      set({
        msgs: [...state.msgs, m].slice(-MAX_MSGS),
        unread: mine || visible() ? state.unread : state.unread + 1,
        notice: mine && state.notice?.kind === "err" ? null : state.notice,
        peek: !mine && !state.open && !quiet ? m : state.peek,
      });
      break;
    }
    case "chat-hide": {
      const ids = new Set(e.ids as number[]);
      set({
        msgs: state.msgs.filter((m) => !ids.has(m.id)),
        peek: state.peek && ids.has(state.peek.id) ? null : state.peek,
      });
      break;
    }
    case "chat-err":
      if (e.why === "muted" || e.why === "held") set({ muted: (e.until as number) ?? 0 });
      set({ notice: { kind: "err", why: String(e.why), msg: String(e.msg), text: lastSent ?? undefined, at: Date.now() } });
      lastSent = null;
      break;
    case "chat-you":
      modPending = false;
      set({ mod: e.mod === true, notice: { kind: "ok", why: "mod", msg: "Signed in as a moderator.", at: Date.now() } });
      break;
    case "chat-modded": {
      const what: Record<string, string> = {
        hide: "Hidden", mute: "Muted", ban: "Banned (their messages hidden)", unmute: "Unmuted",
      };
      set({ notice: { kind: "ok", why: "mod", msg: `${what[e.op as string] ?? "Done"}: ${e.h}`, at: Date.now() } });
      break;
    }
    case "chat-offline":
      if (modPending) {
        // The server closes a socket that sends a wrong key: forget it, or
        // every reconnect would send it again.
        modPending = false;
        try {
          localStorage.removeItem(MOD_KEY);
        } catch {}
        set({ notice: { kind: "err", why: "mod", msg: "That moderator key was refused.", at: Date.now() } });
      }
      set({ joined: false });
      break;
  }
}

function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  loadPanel();
  if (state.open) document.documentElement.dataset.chat = "open";
  live.onChat(onChat);
  live.onSnapshotTaken(onSnapshot);
  live.onTrade((t, isLive) => {
    if (isLive && newsTrade(t)) addChain([tradeLine(t)]);
  });
  live.onEvent((e, isLive) => {
    if (isLive && newsEvent(e)) addChain([eventLine(e)]);
  });
  document.addEventListener("visibilitychange", () => {
    if (visible() && state.unread) set({ unread: 0 });
  });
}

function subscribe(l: () => void) {
  start();
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function useChat(): ChatState {
  return useSyncExternalStore(subscribe, () => state, () => DEFAULTS);
}

export function getChat(): ChatState {
  return state;
}

export function setChatOpen(open: boolean) {
  start();
  if (open && getBookmarks().open) setBookmarksOpen(false);
  set(open ? { open, unread: 0, peek: null, seen: true } : { open });
  const el = document.documentElement;
  if (open) el.dataset.chat = "open";
  else delete el.dataset.chat;
  savePanel();
}

/** The peek waved away: none again in this tab. */
export function dismissPeek() {
  quiet = true;
  if (state.peek) set({ peek: null });
}

/** The first-visit intro waved away: never again in this browser. */
export function dismissIntro() {
  set({ seen: true });
  savePanel();
}

export function setChatEvents(events: boolean) {
  set({ events });
  savePanel();
}

export function clearNotice() {
  if (state.notice) set({ notice: null });
}

/** Sends a line; false if it went nowhere (offline) or was a command. */
export function say(text: string): boolean {
  const t = text.trim();
  const cmd = /^\/mod(?:\s+(\S+))?$/i.exec(t);
  if (cmd) {
    const key = cmd[1];
    try {
      if (!key || key === "off") localStorage.removeItem(MOD_KEY);
      else localStorage.setItem(MOD_KEY, key);
    } catch {}
    if (key && key !== "off") {
      modPending = true;
      live.chat({ t: "chat-mod", op: "auth", key });
    } else {
      set({ mod: false, notice: { kind: "ok", why: "mod", msg: "Moderator key forgotten here.", at: Date.now() } });
    }
    return false;
  }
  if (!t) return false;
  // Never sent: a mistyped "/mod <key>" would show the key to the room.
  if (t.startsWith("/")) {
    set({ notice: { kind: "err", why: "cmd", msg: "That's no command here, so it wasn't sent.", text: t, at: Date.now() } });
    return false;
  }
  if (!live.chat({ t: "chat-say", txt: t })) {
    set({ notice: { kind: "err", why: "offline", msg: "Not connected. Reconnecting…", text: t, at: Date.now() } });
    return false;
  }
  lastSent = t;
  return true;
}

export function report(id: number) {
  if (live.chat({ t: "chat-report", id })) set({ reported: new Set([...state.reported, id]) });
}

export function moderate(op: "hide" | "mute" | "ban" | "unmute", id: number, hours?: number) {
  live.chat(hours != null ? { t: "chat-mod", op, id, hours } : { t: "chat-mod", op, id });
}

/** A handle's color: the same on every page, from its letters. */
export function handleHue(h: string): number {
  let x = 2166136261;
  for (let i = 0; i < h.length; i++) x = Math.imul(x ^ h.charCodeAt(i), 16777619);
  return (x >>> 0) % 360;
}
