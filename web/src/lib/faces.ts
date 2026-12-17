// The page's two faces, for text drawn on a canvas (a canvas font can't
// name a CSS variable). app/layout.tsx sets --font-sans (Space Grotesk) and
// --font-mono (JetBrains Mono) on <html>; until it has, or off the browser,
// the system's faces stand in.

const SANS = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "ui-monospace, 'SF Mono', 'Cascadia Mono', Consolas, monospace";

let cache: { sans: string; mono: string } | null = null;

// Bumps each time web fonts finish loading: text drawn once and kept (the
// pond's label sprites) keys on it, so a label drawn in the stand-in face
// is redrawn in the real one.
let gen = 0;
if (typeof document !== "undefined" && document.fonts) {
  document.fonts.addEventListener("loadingdone", () => gen++);
  document.fonts.ready.then(() => gen++);
}
export function facesGen(): number {
  return gen;
}

export function faces(): { sans: string; mono: string } {
  if (cache) return cache;
  if (typeof document === "undefined") return { sans: SANS, mono: MONO };
  const cs = getComputedStyle(document.documentElement);
  const sans = cs.getPropertyValue("--font-sans").trim();
  const mono = cs.getPropertyValue("--font-mono").trim();
  const out = { sans: sans ? `${sans}, ${SANS}` : SANS, mono: mono ? `${mono}, ${MONO}` : MONO };
  if (sans && mono) cache = out;
  return out;
}
