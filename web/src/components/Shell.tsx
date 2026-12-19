"use client";

// What every page shares: the live feed, the theme, the ticker band (the
// page's section's markets, CoinTicker.tsx), the header with the section
// tabs, the connection banners and the alerts. The
// store is one socket for the whole site, so moving between pages
// (client-side links) keeps it.
// `section` is the page's: "algo" for the Algorand pages (the home page and
// /coin), a Hyperliquid section's key for its page, "market" for /market
// (whose section its query string names). The feed's banners, its trade
// toasts and the tape's controls are for the Algorand pages only.
// The bookmarks panel is on every page too, beside it (Bookmarks.tsx), and so
// is the chat's (Chat.tsx); one of the two is open at a time. Collapsed, they
// are tabs on the window's right edge, one column, the chat's on top. On a
// phone they are in the bottom bar instead, with the sections (PhoneNav.tsx).

import { Suspense, useEffect } from "react";
import { usePrefs } from "@/lib/prefs";
import { API_URL, live, useLive } from "@/lib/store";
import { AlertWatcher } from "./AlertWatcher";
import { BookmarksPanel, BookmarksTab } from "./Bookmarks";
import { Boundary } from "./Boundary";
import { ChatPanel, ChatTab } from "./Chat";
import { CoinTicker } from "./CoinTicker";
import { Header } from "./Header";
import { PhoneNav } from "./PhoneNav";
import type { PageSection } from "./SectionTabs";
import { Toasts } from "./Toasts";

export function Shell({ children, section = "algo" }: { children: React.ReactNode; section?: PageSection }) {
  const chain = section === "algo";
  const prefs = usePrefs();
  const status = useLive((s) => s.status);
  const round = useLive((s) => s.round);

  useEffect(() => {
    live.start(API_URL);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
    // The browser's bar (a phone's toolbar, Safari's tabs) in the page's color.
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", prefs.theme === "light" ? "#ecebe3" : "#050806");
  }, [prefs.theme]);

  return (
    <div className="app">
      {/* A soft glow that breathes with every block, behind everything. */}
      {status === "live" && <div className="aura" key={round} aria-hidden />}
      <Boundary name="ticker band" quiet>
        <CoinTicker section={section} />
      </Boundary>
      <Boundary name="header">
        <Header section={section} />
      </Boundary>
      {chain && status === "warming" && (
        <div className="banner">
          <span className="status warming">
            <i />
          </span>
          Catching up on the last 30 minutes of blocks. The page goes live in a moment.
        </div>
      )}
      {chain && (status === "offline" || status === "connecting") && (
        <div className="banner">
          <span className="status offline">
            <i />
          </span>
          {status === "connecting" ? "Connecting to the live feed…" : "The live feed dropped. Reconnecting…"}
        </div>
      )}
      {children}
      <Boundary name="alerts" quiet>
        <Toasts chain={chain} />
        <AlertWatcher />
      </Boundary>
      {/* A phone's bottom bar: the sections, the bookmarks and the chat (CSS shows it only there). */}
      <Boundary name="phone bar" quiet>
        <PhoneNav section={section} />
      </Boundary>
      {/* The two panels collapsed: tabs on the window's right edge, the chat's first (not on phones). */}
      <div className="edge-tabs">
        <Boundary name="chat tab" quiet>
          <ChatTab />
        </Boundary>
        <Boundary name="bookmarks tab" quiet>
          <BookmarksTab />
        </Boundary>
      </div>
      <Boundary name="bookmarks" quiet>
        {/* It reads the page's market from the query string. */}
        <Suspense fallback={null}>
          <BookmarksPanel />
        </Suspense>
      </Boundary>
      <Boundary name="chat" quiet>
        <ChatPanel />
      </Boundary>
    </div>
  );
}
