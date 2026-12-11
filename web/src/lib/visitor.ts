"use client";

// Who we are to the server: a random id made once and kept in this
// browser's localStorage, nothing else. The server keeps only a hash of it
// (adx/social.py), to count a person once per coin and give their likes
// back. Clearing site data makes a new visitor.
//
// "Human": the server counts visitors a day, and how many of them were
// people rather than crawlers (the bar for opening trading is 100 people a
// day). A page counts as a person once it saw real input (a click, a key,
// a scroll, a touch), or stayed visible and focused for 30 s.

const KEY = "adx.vid";
const WATCHED_MS = 30_000;

export function visitorId(): string {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved && /^[0-9a-f]{32}$/.test(saved)) return saved;
  } catch {}
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    localStorage.setItem(KEY, id);
  } catch {}
  return id;
}

/** Calls `onHuman` once, the first time the page looks like a person's. */
export function watchForHuman(onHuman: () => void): () => void {
  let done = false;
  let seen = 0;
  let last = performance.now();
  const fire = () => {
    if (done) return;
    done = true;
    stop();
    onHuman();
  };
  const events = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
  events.forEach((e) => window.addEventListener(e, fire, { passive: true, once: true }));
  const timer = setInterval(() => {
    const now = performance.now();
    if (document.visibilityState === "visible" && document.hasFocus()) seen += now - last;
    last = now;
    if (seen >= WATCHED_MS) fire();
  }, 1000);
  function stop() {
    events.forEach((e) => window.removeEventListener(e, fire));
    clearInterval(timer);
  }
  return stop;
}
