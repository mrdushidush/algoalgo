// Asset logos: the local copies first (public/logos, written by
// scripts/fetch-logos.mjs for the most traded assets), then the logo URL the
// API carries (Tinyman's list or Pera's CDN), then a generated avatar: a
// two-tone disc keyed by the asset id, with the ticker's first letters.
// Accent colors are decoration only (halos, glows), never data.

import { LOCAL_LOGOS, SUSPICIOUS } from "./logos.generated";
import type { Meta } from "./types";

export function logoSources(id: number, meta?: Meta): string[] {
  if (SUSPICIOUS.has(id)) return [];
  const out: string[] = [];
  if (id in LOCAL_LOGOS) out.push(`/logos/${id}.webp`);
  if (meta?.logo) out.push(meta.logo);
  return out;
}

function hash(id: number): number {
  let h = (id ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** The generated avatar's two stops. */
export function avatarStops(id: number): [string, string] {
  const h = hash(id) % 360;
  return [`hsl(${h} 62% 56%)`, `hsl(${(h + 48) % 360} 58% 38%)`];
}

export function initials(meta: Meta | undefined, id: number): string {
  return (meta?.ticker || `#${id}`).replace(/[^A-Za-z0-9$]/g, "").slice(0, 3).toUpperCase() || "?";
}

function hexToHsl(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h *= 60;
  return [h, s, l];
}

/**
 * A glow color for the asset that shows on either theme: its logo's accent
 * lifted into a readable lightness band, or the avatar hue. Gray logos
 * (ALGO's is black and white) get the page accent.
 */
export function glowOf(id: number, fallback = "#338ced"): string {
  const c = LOCAL_LOGOS[id];
  if (!c) return `hsl(${hash(id) % 360} 62% 56%)`;
  const [h, s, l] = hexToHsl(c);
  if (s < 0.18) return fallback;
  return `hsl(${Math.round(h)} ${Math.round(Math.max(0.5, s) * 100)}% ${Math.round(Math.min(0.62, Math.max(0.48, l)) * 100)}%)`;
}

// ---------- canvas images ----------
// One HTMLImageElement per asset for the canvases. A source that fails moves
// on to the next; when none is left the asset draws its avatar.

type Entry = { img: HTMLImageElement; srcs: string[]; i: number; dead: boolean };
const cache = new Map<number, Entry>();

export function logoImage(id: number, meta?: Meta): HTMLImageElement | null {
  let e = cache.get(id);
  if (!e) {
    const srcs = logoSources(id, meta);
    e = { img: new Image(), srcs, i: 0, dead: srcs.length === 0 };
    const entry = e;
    entry.img.decoding = "async";
    entry.img.onerror = () => {
      entry.i++;
      if (entry.i < entry.srcs.length) entry.img.src = entry.srcs[entry.i];
      else entry.dead = true;
    };
    if (!entry.dead) entry.img.src = srcs[0];
    cache.set(id, entry);
  } else if (e.dead && meta?.logo && !e.srcs.includes(meta.logo)) {
    // Meta arrived after the first ask.
    e.srcs.push(meta.logo);
    e.dead = false;
    e.img.src = meta.logo;
  }
  if (e.dead) return null;
  return e.img.complete && e.img.naturalWidth > 0 ? e.img : null;
}
