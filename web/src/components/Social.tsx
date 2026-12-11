"use client";

// People: how many are here, who watches a coin, likes. All anonymous
// (lib/visitor.ts, adx/social.py).

import { useEffect, useRef, useState } from "react";
import { fmtInt } from "@/lib/format";
import { live, useLive } from "@/lib/store";

/** "12 watching live": distinct visitors with the page open right now. */
export function Presence() {
  const online = useLive((s) => s.social?.online ?? 0);
  const prev = useRef(online);
  const [bump, setBump] = useState(false);
  useEffect(() => {
    if (online > prev.current) {
      setBump(true);
      const t = setTimeout(() => setBump(false), 700);
      prev.current = online;
      return () => clearTimeout(t);
    }
    prev.current = online;
  }, [online]);
  if (!online) return null;
  return (
    <span className={`presence ${bump ? "bump" : ""}`} title="People with this page open right now (you included)">
      <i aria-hidden />
      <b className="num">{fmtInt(online)}</b> watching live
    </span>
  );
}

/** A heart and its count; one like per visitor, a click toggles it. */
export function LikeButton({ asset, compact = false }: { asset: number; compact?: boolean }) {
  const liked = useLive((s) => s.liked.has(asset));
  const n = useLive((s) => s.social?.likes[asset] ?? 0);
  const [pop, setPop] = useState(0);
  return (
    <button
      className={`like ${liked ? "on" : ""} ${compact ? "compact" : ""}`}
      aria-pressed={liked}
      aria-label={liked ? `Unlike (${n} likes)` : `Like (${n} likes)`}
      title={liked ? "You like this. Click to take it back." : "Like it"}
      onClick={(e) => {
        e.stopPropagation();
        if (!liked) setPop((k) => k + 1);
        live.like(asset, !liked);
      }}
    >
      <span className="hrt" key={pop}>
        {liked ? "♥" : "♡"}
      </span>
      <span className="num">{fmtInt(n)}</span>
    </button>
  );
}

/** Who ever watched it, and who's watching it now. */
export function Watchers({ asset, now = true }: { asset: number; now?: boolean }) {
  const total = useLive((s) => s.social?.watchers[asset] ?? 0);
  const watching = useLive((s) => s.social?.watching[asset] ?? 0);
  return (
    <span className="watchers" title={`${fmtInt(total)} people have watched it here; ${fmtInt(watching)} right now`}>
      <span aria-hidden>👁</span> <span className="num">{fmtInt(total)}</span>
      {now && watching > 0 && (
        <span className="now">
          <i aria-hidden /> {fmtInt(watching)} now
        </span>
      )}
    </span>
  );
}
