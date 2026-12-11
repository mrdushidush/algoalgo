"use client";

// Little synthesized sounds, no audio files: a blip per trade (bigger is
// lower; buys rise, sells fall), a soft tick per block, a low gong for a
// whale, a sparkle for an arbitrage cycle. Rate-limited so a 140-swap block
// is a flurry, not a wall.

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let budget = 0;
let budgetAt = 0;

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!ctx) {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.18;
    master.connect(ctx.destination);
  }
  if (ctx.state === "suspended") ctx.resume();
  return ctx;
}

/** Call from a click so the browser lets audio start. */
export function unlockAudio() {
  audio();
}

function allow(): boolean {
  const now = performance.now();
  budget = Math.min(8, budget + ((now - budgetAt) / 1000) * 10);
  budgetAt = now;
  if (budget < 1) return false;
  budget -= 1;
  return true;
}

function tone(freq: number, to: number, dur: number, type: OscillatorType, gain: number, delay = 0) {
  const c = audio();
  if (!c || !master) return;
  const t0 = c.currentTime + delay;
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t0);
  o.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(gain, t0 + 0.008);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(master);
  o.start(t0);
  o.stop(t0 + dur + 0.02);
}

export function tradeSound(usd: number | null, side: "buy" | "sell" | "arb", tier: number) {
  if (tier >= 4) return whale();
  if (side === "arb") return sparkle();
  if (!allow()) return;
  const v = Math.max(0.5, usd ?? 1);
  // $1 -> ~1400 Hz, $1k -> ~520 Hz, $10k -> ~360 Hz
  const f = 1400 / (1 + Math.log10(v) * 0.6);
  const up = side === "buy";
  tone(f, up ? f * 1.35 : f / 1.35, 0.09 + Math.min(0.12, Math.log10(v) * 0.03), "triangle", 0.25 + Math.min(0.4, Math.log10(v) * 0.1));
}

export function blockSound() {
  tone(2400, 1800, 0.03, "sine", 0.08);
}

function whale() {
  tone(110, 80, 1.6, "sine", 0.7);
  tone(220, 160, 1.2, "triangle", 0.25, 0.02);
  tone(330, 300, 0.8, "sine", 0.12, 0.05);
}

function sparkle() {
  if (!allow()) return;
  [1568, 2093, 2637].forEach((f, i) => tone(f, f, 0.07, "sine", 0.12, i * 0.045));
}

/** A price alert: a rising three-note chime, twice. It plays whatever the
 * site's sound switch says: the visitor asked for this one. */
export function alertSound() {
  for (const rep of [0, 0.7]) [880, 1175, 1568].forEach((f, i) => tone(f, f, 0.26, "sine", 0.5, rep + i * 0.13));
}
