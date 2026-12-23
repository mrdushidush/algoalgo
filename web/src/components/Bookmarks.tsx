"use client";

// Bookmarks (lib/bookmarks.ts) on screen:
// - BookmarksPanel: the side panel on every page (Shell), collapsed to a tab
//   on the window's right edge (BookmarksTab). Its lists are named and switched at the top;
//   a bookmark opens its market's page, drags to another place or onto
//   another list, and goes with its ×. A chart in full screen keeps the
//   panel, and opening a bookmark from it keeps the full screen
//   (lib/chart/full.ts). Alt+B opens and closes it.
// - BookmarkButton: a market's page and its chart's bar: which lists keep
//   it, ticked in a menu, and a new list made there.
// - PanelToggle: the chart bar's button for the panel.
// The search's rows have a star of their own (chart/SymbolSearch.tsx).

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  activeList,
  addList,
  deleteList,
  inList,
  type Mark,
  markId,
  MAX_NAME,
  moveMark,
  removeMark,
  renameList,
  setActiveList,
  setPanelOpen,
  toggleMark,
  useBookmarks,
} from "@/lib/bookmarks";
import { carryFull } from "@/lib/chart/full";
import { fmtUnit, unitOf } from "@/lib/chart/fmt";
import { chg, fmtPx, USD, useDenom } from "@/lib/denom";
import { tickerOf } from "@/lib/format";
import { describeCoin, getTick } from "@/lib/hl/client";
import { useLivePrices } from "@/lib/hl/hooks";
import { hlCoin, isHl, marketHref, parseMarket } from "@/lib/market";
import { chgIn, pairTicker, pxIn } from "@/lib/pairs";
import { useLive } from "@/lib/store";
import { ALGO } from "@/lib/types";
import { AssetIcon, TickerIcon } from "./AssetIcon";
import { Delta } from "./Delta";

const ico = { width: 16, height: 16, viewBox: "0 0 16 16", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };

export function BookmarkIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg {...ico} fill={filled ? "currentColor" : "none"} stroke="currentColor">
      <path d="M4.5 2.5h7v11L8 10.8l-3.5 2.7z" />
    </svg>
  );
}

export function StarIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg {...ico} fill={filled ? "currentColor" : "none"} stroke="currentColor">
      <path d="M8 2.2l1.75 3.6 3.95.55-2.87 2.77.7 3.93L8 11.2l-3.53 1.85.7-3.93L2.3 6.35l3.95-.55z" />
    </svg>
  );
}

function typing(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

/** Below this width the panel covers the page instead of sitting beside it. */
const narrow = () => window.matchMedia("(max-width: 1099px)").matches;

/** The market (and pair) the page shows, as a bookmark would keep it. */
function useCurrent(): string | null {
  const path = usePathname();
  const sp = useSearchParams();
  if (path === "/coin") {
    const k = parseMarket(sp.get("id"));
    const q = sp.get("q");
    return k == null ? null : q && q !== "usd" ? `${k}|${q}` : k;
  }
  if (path === "/market") return parseMarket(sp.get("s"));
  return null;
}

// --- the panel ---

type Naming = { mode: "new" } | { mode: "rename"; id: string };

export function BookmarksPanel() {
  const bm = useBookmarks();
  const list = activeList(bm);
  const current = useCurrent();
  const [naming, setNaming] = useState<Naming | null>(null);
  const [name, setName] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [drag, setDrag] = useState<{ from: number; over: number | null; list: string | null } | null>(null);

  useEffect(() => {
    const el = document.documentElement;
    if (bm.open) el.dataset.bm = "open";
    else delete el.dataset.bm;
  }, [bm.open]);

  // Alt+B, anywhere but in a text field.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target) || !e.altKey || e.ctrlKey || e.metaKey || e.code !== "KeyB") return;
      e.preventDefault();
      setPanelOpen(!bmOpen());
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  useEffect(() => setConfirm(false), [list.id]);

  if (!bm.open) return null; // BookmarksTab stands for it

  const startNaming = (n: Naming) => {
    setNaming(n);
    setName(n.mode === "rename" ? bm.lists.find((l) => l.id === n.id)?.name ?? "" : "");
    setConfirm(false);
  };
  const submitName = () => {
    if (!naming) return;
    if (naming.mode === "new") addList(name);
    else renameList(naming.id, name);
    setNaming(null);
  };

  return (
    <>
      <div className="bm-scrim" onClick={() => setPanelOpen(false)} aria-hidden />
      <aside className="bm-panel" aria-label="Bookmarks">
        <div className="bm-head">
          <BookmarkIcon filled />
          <b>Bookmarks</b>
          <span className="spacer" />
          <button className="bm-icon-btn" onClick={() => setPanelOpen(false)} title="Collapse (Alt+B)" aria-label="Collapse bookmarks" aria-expanded>
            <svg {...ico} fill="none" stroke="currentColor">
              <path d="M6 3.5L10.5 8 6 12.5" />
            </svg>
          </button>
        </div>

        <div className="bm-lists" role="tablist" aria-label="Lists">
          {bm.lists.map((l) => (
            <button
              key={l.id}
              role="tab"
              aria-selected={l.id === list.id}
              className={`bm-chip${drag?.list === l.id ? " drop" : ""}`}
              onClick={() => setActiveList(l.id)}
              onDoubleClick={() => startNaming({ mode: "rename", id: l.id })}
              title={l.id === list.id ? "Double-click to rename" : `Show “${l.name}”`}
              // A bookmark dropped on another list moves there.
              onDragOver={(e) => {
                if (!drag || l.id === list.id) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (drag.list !== l.id) setDrag({ ...drag, over: null, list: l.id });
              }}
              onDragLeave={() => drag?.list === l.id && setDrag({ ...drag, list: null })}
              onDrop={(e) => {
                e.preventDefault();
                if (!drag) return;
                const m = list.items[drag.from];
                if (m && !inList(l, m)) toggleMark(l.id, m);
                if (m) removeMark(list.id, m);
                setDrag(null);
              }}
            >
              {l.name} <span className="faint num">{l.items.length}</span>
            </button>
          ))}
          <button className="bm-chip bm-new" onClick={() => startNaming({ mode: "new" })} title="Make another list">
            + New list
          </button>
        </div>

        {naming && (
          <form
            className="bm-form"
            onSubmit={(e) => {
              e.preventDefault();
              submitName();
            }}
          >
            <input
              autoFocus
              value={name}
              maxLength={MAX_NAME}
              placeholder={naming.mode === "new" ? "The new list's name" : "Its name"}
              aria-label={naming.mode === "new" ? "The new list's name" : "The list's name"}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setNaming(null);
                }
              }}
            />
            <button type="submit" className="chip primary" disabled={naming.mode === "rename" && !name.trim()}>
              {naming.mode === "new" ? "Make" : "Save"}
            </button>
            <button type="button" className="chip" onClick={() => setNaming(null)}>
              Cancel
            </button>
          </form>
        )}

        <div className="bm-list-head">
          <b title={list.name}>{list.name}</b>
          <span className="spacer" />
          <button className="link-btn" onClick={() => startNaming({ mode: "rename", id: list.id })}>
            Rename
          </button>
          <button
            className="link-btn danger"
            onClick={() => (list.items.length ? setConfirm(true) : deleteList(list.id))}
            disabled={bm.lists.length === 1 && !list.items.length}
            title={bm.lists.length === 1 ? "Empty this list" : "Delete this list"}
          >
            {bm.lists.length === 1 ? "Clear" : "Delete"}
          </button>
        </div>
        {confirm && (
          <div className="bm-confirm" role="alert">
            <span>
              {bm.lists.length === 1 ? "Take out" : `Delete “${list.name}” and`} its {list.items.length} bookmark
              {list.items.length === 1 ? "" : "s"}?
            </span>
            <button
              className="chip danger"
              onClick={() => {
                deleteList(list.id);
                setConfirm(false);
              }}
            >
              {bm.lists.length === 1 ? "Clear" : "Delete"}
            </button>
            <button className="chip" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </div>
        )}

        <Items
          listId={list.id}
          items={list.items}
          current={current}
          drag={drag}
          setDrag={setDrag}
        />

        <div className="bm-foot faint">
          Kept in this browser. Add a market with its <StarIcon /> in the search (/) or on its page; drag to reorder, or onto another list to move it.
        </div>
      </aside>
    </>
  );
}

const bmOpen = () => document.documentElement.dataset.bm === "open";

type Drag = { from: number; over: number | null; list: string | null };

function Items({ listId, items, current, drag, setDrag }: {
  listId: string;
  items: Mark[];
  current: string | null;
  drag: Drag | null;
  setDrag: (d: Drag | null) => void;
}) {
  const meta = useLive((s) => s.meta);
  const assets = useLive((s) => s.assets);
  const algo = useLive((s) => s.algo);
  const algoUsd = useLive((s) => s.algoUsd);
  const d = useDenom();
  const st = { algo, assets, algoUsd };
  // Hyperliquid's prices for the ones from there, live while shown.
  const hl = useMemo(() => items.filter((m) => isHl(m.k)).map((m) => describeCoin(hlCoin(m.k))), [items]);
  useLivePrices(hl, 1000);

  if (!items.length) {
    return (
      <div className="bm-empty faint">
        Nothing in this list yet. Star a market in the search (/) or with the <BookmarkIcon /> button on its page.
      </div>
    );
  }

  const open = (id: string) => {
    if (id !== current) carryFull();
    if (narrow()) setPanelOpen(false);
  };

  return (
    <div className="bm-items" role="list" onDragLeave={(e) => e.currentTarget === e.target && drag && setDrag({ ...drag, over: null })}>
      {items.map((m, i) => {
        const id = markId(m);
        let icon: React.ReactNode, name: React.ReactNode, sub: string, px: string, c: number | null;
        if (isHl(m.k)) {
          const x = describeCoin(hlCoin(m.k));
          const t = getTick(x.coin);
          icon = <TickerIcon ticker={x.ticker} size={22} />;
          name = x.ticker;
          sub = `${x.name !== x.ticker ? x.name : "Perpetual"}${x.dex ? ` · ${x.dex}` : ""}`;
          px = t?.px != null ? fmtUnit("usd", t.px) : "—";
          c = t?.px != null && t.prev ? t.px / t.prev - 1 : null;
        } else {
          const a = Number(m.k);
          const mt = meta[a];
          icon = <AssetIcon meta={mt} id={a} size={22} />;
          if (m.q) {
            const qid = unitOf(m.q).id;
            name = `${pairTicker(mt, a)}/${unitOf(m.q).label}`;
            sub = `${tickerOf(mt, a)} in ${qid === ALGO ? "ALGO" : qid != null ? tickerOf(meta[qid], qid) : "USD"}`;
            const p = pxIn(st, a, m.q);
            px = p != null ? fmtUnit(m.q, p) : "—";
            c = chgIn(st, a, m.q);
          } else {
            // A coin in itself is 1: ALGO in ALGO shows in dollars.
            const dd = d.id === a ? USD : d;
            const s = a === ALGO ? algo : assets[a];
            name = tickerOf(mt, a);
            sub = mt?.name ?? (a === ALGO ? "Algorand" : `Asset ${a}`);
            px = s?.p != null ? fmtPx(dd, s.p) : "—";
            c = s ? chg(dd, s.c1h) : null;
          }
        }
        const href = marketHref(m.k, m.q);
        const over = drag && drag.list == null && drag.over === i && drag.from !== i && drag.from !== i - 1;
        return (
          <div
            key={id}
            role="listitem"
            className={`bm-row${id === current ? " cur" : ""}${drag?.from === i ? " dragging" : ""}${over ? " over" : ""}`}
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", href);
              setDrag({ from: i, over: null, list: null });
            }}
            onDragOver={(e) => {
              if (!drag) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const r = e.currentTarget.getBoundingClientRect();
              const at = e.clientY < r.top + r.height / 2 ? i : i + 1;
              if (drag.over !== at || drag.list != null) setDrag({ ...drag, over: at, list: null });
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag?.over != null) moveMark(listId, drag.from, drag.over > drag.from ? drag.over - 1 : drag.over);
              setDrag(null);
            }}
            onDragEnd={() => setDrag(null)}
          >
            <Link prefetch={false} href={href} className="bm-link" onClick={() => open(id)} aria-current={id === current ? "page" : undefined} draggable={false}>
              {icon}
              <span className="bm-name">
                <b>{name}</b>
                <span className="faint">{sub}</span>
              </span>
              <span className="bm-px num">
                {px}
                <Delta c={c} digits={2} />
              </span>
            </Link>
            <button className="bm-x" onClick={() => removeMark(listId, m)} title="Take it out of this list" aria-label={`Take ${typeof name === "string" ? name : "it"} out of this list`}>
              ×
            </button>
          </div>
        );
      })}
      {drag && drag.list == null && drag.over === items.length && drag.from !== items.length - 1 && <div className="bm-drop-end" />}
    </div>
  );
}

// --- the panel collapsed: a tab on the window's right edge (Shell's edge-tabs), below the chat's ---

export function BookmarksTab() {
  const bm = useBookmarks();
  if (bm.open) return null;
  const n = activeList(bm).items.length;
  return (
    <button
      className="bm-tab"
      onClick={() => setPanelOpen(true)}
      title="Bookmarks (Alt+B)"
      aria-label={n ? `Open bookmarks, ${n} in this list` : "Open bookmarks"}
      aria-expanded={false}
    >
      <BookmarkIcon filled={n > 0} />
      <span>Bookmarks</span>
      {n > 0 && <b className="bm-tab-n num">{n}</b>}
    </button>
  );
}

// --- the chart bar's button for the panel ---

export function PanelToggle() {
  const bm = useBookmarks();
  return (
    <button
      className="chip icon-chip"
      aria-pressed={bm.open}
      onClick={() => setPanelOpen(!bm.open)}
      title={bm.open ? "Hide the bookmarks (Alt+B)" : "Bookmarks: switch to another market (Alt+B)"}
      aria-label={bm.open ? "Hide the bookmarks" : "Show the bookmarks"}
    >
      <BookmarkIcon filled={bm.open} />
    </button>
  );
}

// --- a market's own button: which lists keep it ---

export function BookmarkButton({ mark, label, compact = false }: { mark: Mark; label: string; compact?: boolean }) {
  const bm = useBookmarks();
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const [name, setName] = useState("");
  const kept = bm.lists.filter((l) => inList(l, mark));

  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
        btn.current?.focus();
      }
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [at]);

  const toggle = () => {
    if (at) return setAt(null);
    const r = btn.current!.getBoundingClientRect();
    const W = 260;
    setAt({ left: Math.max(8, Math.min(window.innerWidth - W - 8, r.left)), top: r.bottom + 6 });
    setName("");
  };

  const title = kept.length ? `In ${kept.map((l) => `“${l.name}”`).join(", ")}` : `Bookmark ${label}`;
  return (
    <>
      <button
        ref={btn}
        className={`chip${compact ? " icon-chip" : ""} bm-btn${kept.length ? " on" : ""}`}
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={!!at}
        title={title}
        aria-label={compact ? title : undefined}
      >
        <StarIcon filled={kept.length > 0} />
        {!compact && (kept.length ? "Bookmarked" : "Bookmark")}
      </button>
      {at &&
        createPortal(
          <div ref={menu} className="bm-menu" role="menu" aria-label={`Lists for ${label}`} style={{ left: at.left, top: at.top }}>
            <div className="bm-menu-head faint">Keep {label} in</div>
            {bm.lists.map((l) => {
              const on = inList(l, mark);
              return (
                <button key={l.id} role="menuitemcheckbox" aria-checked={on} onClick={() => toggleMark(l.id, mark)}>
                  <span className={`bm-check${on ? " on" : ""}`} aria-hidden>
                    {on ? "✓" : ""}
                  </span>
                  <span className="bm-menu-name">{l.name}</span>
                  <span className="faint num">{l.items.length}</span>
                </button>
              );
            })}
            <form
              className="bm-menu-new"
              onSubmit={(e) => {
                e.preventDefault();
                const id = addList(name);
                if (id) toggleMark(id, mark);
                setName("");
              }}
            >
              <input value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} placeholder="New list…" aria-label="A new list for it" />
              <button type="submit" className="chip" disabled={!name.trim()}>
                Add
              </button>
            </form>
            <button
              className="bm-menu-show"
              onClick={() => {
                setPanelOpen(true);
                setAt(null);
              }}
            >
              <BookmarkIcon /> <span>Show the bookmarks</span>
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}
