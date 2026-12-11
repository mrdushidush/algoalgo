"use client";

import { useState } from "react";
import { tickerOf } from "@/lib/format";
import { avatarStops, initials, logoSources } from "@/lib/logos";
import type { Meta } from "@/lib/types";

/**
 * An asset's logo: the local copy, then the API's URL, then a generated
 * avatar (two-tone disc + ticker letters) when neither loads.
 */
export function AssetIcon({
  meta,
  id,
  small,
  size,
  className = "",
}: {
  meta?: Meta;
  id: number;
  small?: boolean;
  size?: number;
  className?: string;
}) {
  const px = size ?? (small ? 16 : 22);
  const srcs = logoSources(id, meta);
  // Remember which source failed for which asset, so a reused element
  // (a row now showing another asset) starts from the top again.
  const [failed, setFailed] = useState<{ id: number; n: number }>({ id, n: 0 });
  const n = failed.id === id ? failed.n : 0;
  const style = { width: px, height: px };
  if (n < srcs.length) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        className={`icon ${className}`}
        style={style}
        src={srcs[n]}
        alt=""
        loading="lazy"
        decoding="async"
        onError={() => setFailed({ id, n: n + 1 })}
      />
    );
  }
  const [a, b] = avatarStops(id);
  const t = initials(meta, id);
  return (
    <span
      className={`icon avatar ${className}`}
      aria-hidden
      style={{
        ...style,
        background: `linear-gradient(135deg, ${a}, ${b})`,
        fontSize: Math.max(7, px * (t.length > 2 ? 0.32 : 0.4)),
      }}
    >
      {t}
    </span>
  );
}

/** A pair: the traded asset, with the one it was paid in as a badge. */
export function PairIcon({ meta, base, quote, size = 20 }: { meta: Record<number, Meta>; base: number; quote: number; size?: number }) {
  return (
    <span className="pair" style={{ width: size + 4, height: size + 2 }}>
      <AssetIcon meta={meta[base]} id={base} size={size} />
      <AssetIcon meta={meta[quote]} id={quote} size={Math.round(size * 0.55)} className="badge" />
    </span>
  );
}

/** A route's assets, overlapping like a hand of cards. */
export function PathIcons({ meta, path, size = 18 }: { meta: Record<number, Meta>; path: number[]; size?: number }) {
  const ids = [...new Set(path)].slice(0, 4);
  return (
    <span className="stack">
      {ids.map((id) => (
        <AssetIcon key={id} meta={meta[id]} id={id} size={size} />
      ))}
    </span>
  );
}

export function ticker(meta: Record<number, Meta>, id: number): string {
  return tickerOf(meta[id], id);
}

/** A mark for an asset no public list vouches for (its name is whatever its creator typed). */
export function Unverified({ m }: { m?: Meta | null }) {
  if (!m || m.listed) return null;
  return (
    <span className="tag unverified" title="Not on Tinyman's asset list: its name and ticker are whatever its creator typed. Check the asset id.">
      unverified
    </span>
  );
}

/** A market without a logo of ours (a Hyperliquid stock, coin or index):
 * the same two-tone disc, colored by its ticker, with its letters. */
export function TickerIcon({ ticker, size = 22 }: { ticker: string; size?: number }) {
  let n = 0;
  for (let i = 0; i < ticker.length; i++) n = (n * 31 + ticker.charCodeAt(i)) >>> 0;
  const [a, b] = avatarStops(n);
  const t = ticker.replace(/^k(?=[A-Z])/, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "?";
  return (
    <span
      className="icon avatar"
      aria-hidden
      style={{ width: size, height: size, background: `linear-gradient(135deg, ${a}, ${b})`, fontSize: Math.max(7, size * (t.length > 2 ? 0.32 : 0.4)) }}
    >
      {t}
    </span>
  );
}
