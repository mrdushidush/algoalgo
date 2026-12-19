"use client";

// A phone's bottom bar, in the thumb's reach: the four sections, then the
// bookmarks and the chat. It stands in for the header's section tabs and the
// two tabs on the window's right edge, which a phone hides (globals.css shows
// the bar only at phone widths, so a desktop never sees it).

import { activeList, setPanelOpen, useBookmarks } from "@/lib/bookmarks";
import { setChatOpen, useChat } from "@/lib/chat";
import { fmtInt } from "@/lib/format";
import { useLive } from "@/lib/store";
import { BookmarkIcon } from "./Bookmarks";
import { ChatIcon } from "./Chat";
import { SectionLinks, type PageSection } from "./SectionTabs";

export function PhoneNav({ section }: { section: PageSection }) {
  const bm = useBookmarks();
  const chat = useChat();
  const online = useLive((s) => s.social?.online ?? 0);
  const saved = activeList(bm).items.length;
  const unread = chat.open ? 0 : chat.unread;

  return (
    <nav className="phone-nav" aria-label="Sections, bookmarks and chat">
      <SectionLinks section={section} />
      <button
        className="pn-item pn-saved"
        aria-expanded={bm.open}
        onClick={() => setPanelOpen(!bm.open)}
        aria-label={saved ? `Bookmarks, ${saved} in this list` : "Bookmarks"}
      >
        <span className="pn-ico">
          <BookmarkIcon filled={saved > 0} />
          {saved > 0 && <b className="pn-count num">{saved}</b>}
        </span>
        <span className="pn-label">Saved</span>
      </button>
      <button
        className={`pn-item pn-chat${unread > 0 ? " unread" : ""}`}
        aria-expanded={chat.open}
        onClick={() => setChatOpen(!chat.open)}
        aria-label={["Live chat", online > 0 ? `${fmtInt(online)} here` : "", unread > 0 ? `${unread} new` : ""].filter(Boolean).join(", ")}
      >
        <span className="pn-ico">
          <ChatIcon />
          {unread > 0 ? (
            <b className="chat-badge num">{unread > 99 ? "99+" : unread}</b>
          ) : (
            online > 0 && (
              <b className="pn-here num">
                <i aria-hidden />
                {fmtInt(online)}
              </b>
            )
          )}
        </span>
        <span className="pn-label">Chat</span>
      </button>
    </nav>
  );
}
