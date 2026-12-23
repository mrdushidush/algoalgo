"use client";

// Find any coin, pair or market from any page: the header's search, or / or
// Ctrl+K (⌘K) anywhere but in a text field. The same search as the chart's
// (chart/SymbolSearch.tsx), which typing a ticker on a chart also opens.

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { SearchIcon } from "./chart/parts";
import { SymbolSearch } from "./chart/SymbolSearch";

function typing(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

export function SearchButton() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target)) return;
      const mod = e.ctrlKey || e.metaKey;
      if ((mod && !e.altKey && e.key.toLowerCase() === "k") || (!mod && !e.altKey && e.key === "/")) {
        e.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  return (
    <>
      <button className="search-btn" onClick={() => setOpen(true)} aria-haspopup="dialog" title="Find a coin, a pair (eth/btc) or a market: / or Ctrl+K">
        <SearchIcon />
        <span className="search-label">Search coins &amp; pairs</span>
        <kbd>/</kbd>
      </button>
      {/* Not in the header: its backdrop-filter makes a fixed box inside it
          fixed to the header, so the search's backdrop covered that alone and
          a tap beside the box opened the coin under it. */}
      {open && createPortal(<SymbolSearch initial="" close={() => setOpen(false)} />, document.fullscreenElement ?? document.body)}
    </>
  );
}
