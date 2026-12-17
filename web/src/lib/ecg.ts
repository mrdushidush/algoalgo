// The ECG trace both heartbeats draw: Algorand's blocks on the home page, a
// Hyperliquid section's trading on its page. Each beat is a PQRST complex
// whose height says how big it was; single trades blip the line (buys up,
// sells down); ECG paper scrolls under it; a glowing pen leads it and flares
// on each beat; the newest beat's size floats above its peak for 5 s.

import { faces } from "./faces";

// The PQRST complex: [center ms, width ms, amplitude], R = 1.
const WAVE: [number, number, number][] = [
  [60, 28, 0.1],
  [185, 13, -0.13],
  [222, 17, 1],
  [262, 17, -0.3],
  [500, 75, 0.2],
];
/** When the R peak comes, in ms after the beat starts. */
export const R_AT = 222;

function wave(dt: number): number {
  let v = 0;
  for (const [c, s, a] of WAVE) {
    const z = (dt - c) / s;
    v += a * Math.exp(-0.5 * z * z);
  }
  return v;
}

/** A beat's height (0.32–1) for a volume, against the biggest lately. */
export function amplitude(usd: number, ref: number): number {
  return 0.32 + 0.68 * Math.min(1, Math.log10(1 + usd) / Math.log10(1 + ref));
}

export type EcgBeat = { t: number; a: number };
export type EcgBlip = { t: number; a: number };

export type Pal = { accent: string; ink: string; ink2: string; ink3: string; grid: string; surface: string; dark: boolean };

export function readPal(): Pal {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return {
    accent: v("--accent"), ink: v("--ink"), ink2: v("--ink-2"), ink3: v("--ink-3"), grid: v("--grid"),
    surface: v("--surface-2"), dark: document.documentElement.dataset.theme !== "light",
  };
}

export type EcgFrame<B extends EcgBeat> = {
  w: number;
  H: number;
  now: number;
  speed: number; // px per ms
  head: number; // px between the newest point and the right edge
  beats: B[]; // oldest first; the ones gone off the left are dropped
  blips: EcgBlip[];
  pal: Pal;
  /** The small label under a beat (its round, its time). */
  under: (b: B) => string;
  /** The newest beat's size, shown above its peak; null for none. */
  top: (b: B) => string | null;
  /** The beat under the pointer, if any: a dashed line marks it. */
  hovered: (b: B) => boolean;
};

/** One frame of the trace (the canvas already scaled for its pixel ratio). */
export function drawEcg<B extends EcgBeat>(ctx: CanvasRenderingContext2D, f: EcgFrame<B>) {
  const { w, H, now, speed, head, beats, blips, pal: p } = f;
  const span = (w - head) / speed;
  const t0 = now - span - 900;
  while (beats.length && beats[0].t < t0) beats.shift();
  while (blips.length && blips[0].t < t0) blips.shift();

  ctx.clearRect(0, 0, w, H);
  const mid = H * 0.64;
  const up = H * 0.5;

  // ECG paper: minor squares every 18 px, a major line a second; it
  // scrolls with the trace so even a flat line moves.
  const shift = (now * speed) % 90;
  ctx.lineWidth = 1;
  ctx.strokeStyle = p.grid;
  const base = w - head - shift + 90;
  for (let k = 0; base - k * 18 > -1; k++) {
    const x = base - k * 18;
    ctx.globalAlpha = k % 5 === 0 ? 0.55 : 0.22;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, H);
    ctx.stroke();
  }
  for (let y = mid % 18; y < H; y += 18) {
    ctx.globalAlpha = Math.abs(y - mid) < 1 ? 0.5 : 0.22;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(w, Math.round(y) + 0.5);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // Labels under each beat; a crosshair on the hovered one.
  ctx.font = `500 10px ${faces().mono}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  for (const b of beats) {
    const x = w - head - (now - (b.t + R_AT)) * speed;
    if (x < 30 || x > w - head) continue;
    ctx.fillStyle = p.ink3;
    ctx.fillText(f.under(b), x, H - 6);
    if (f.hovered(b)) {
      ctx.strokeStyle = p.ink2;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 4);
      ctx.lineTo(Math.round(x) + 0.5, H - 18);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // The trace: every half pixel, the beats and blips near that moment.
  ctx.beginPath();
  let bi = 0;
  let li = 0;
  let headY = mid;
  for (let x = 0; x <= w - head; x += 0.5) {
    const t = now - (w - head - x) / speed;
    let v = 0.012 * Math.sin(t / 170) + 0.008 * Math.sin(t / 53 + 1.3) + 0.004 * Math.sin(t / 23);
    while (bi < beats.length && beats[bi].t < t - 800) bi++;
    for (let k = bi; k < beats.length && beats[k].t <= t + 100; k++) v += wave(t - beats[k].t) * beats[k].a;
    while (li < blips.length && blips[li].t < t - 140) li++;
    for (let k = li; k < blips.length && blips[k].t <= t + 100; k++) {
      const z = (t - blips[k].t - 30) / 22;
      v += blips[k].a * Math.exp(-0.5 * z * z);
    }
    const y = mid - v * up;
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
    headY = y;
  }
  ctx.strokeStyle = p.accent;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.shadowColor = p.accent;
  ctx.shadowBlur = p.dark ? 10 : 3;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // The newest beat's size, above its peak, for five seconds.
  const nb = beats[beats.length - 1];
  if (nb) {
    const age = now - nb.t;
    const x = w - head - (age - R_AT) * speed;
    const text = age > R_AT && age < 5000 && x > 60 ? f.top(nb) : null;
    if (text) {
      ctx.font = `600 11px ${faces().mono}`;
      const tw = ctx.measureText(text).width + 14;
      const y = Math.max(12, mid - nb.a * up - 16);
      ctx.globalAlpha = age < 400 ? (age - R_AT) / (400 - R_AT) : age > 4200 ? (5000 - age) / 800 : 1;
      ctx.fillStyle = p.surface;
      ctx.beginPath();
      ctx.roundRect(x - tw / 2, y - 10, tw, 20, 10);
      ctx.fill();
      ctx.strokeStyle = p.accent;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = p.ink;
      ctx.textBaseline = "middle";
      ctx.fillText(text, x, y + 0.5);
      ctx.globalAlpha = 1;
    }
  }

  // The pen: a glowing dot that flares on each beat.
  const since = nb ? now - nb.t - R_AT : 9999;
  const flare = since > -R_AT && since < 900 ? Math.exp(-Math.max(0, since) / 260) : 0;
  const hx = w - head;
  const g = ctx.createRadialGradient(hx, headY, 0, hx, headY, 10 + 10 * flare);
  g.addColorStop(0, p.accent);
  g.addColorStop(1, "transparent");
  ctx.globalAlpha = 0.45 + 0.4 * flare;
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(hx, headY, 10 + 10 * flare, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.fillStyle = p.accent;
  ctx.beginPath();
  ctx.arc(hx, headY, 3, 0, Math.PI * 2);
  ctx.fill();

  // Fade the oldest edge out.
  ctx.globalCompositeOperation = "destination-out";
  const fade = ctx.createLinearGradient(0, 0, w * 0.16, 0);
  fade.addColorStop(0, "rgba(0,0,0,1)");
  fade.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, w * 0.16, H);
  ctx.globalCompositeOperation = "source-over";
}

/** The beat nearest a pointer x (within 28 px), for a tooltip. */
export function beatAt<B extends EcgBeat>(beats: B[], x: number, w: number, head: number, speed: number, now: number): B | null {
  let best: B | null = null;
  let bd = 28;
  for (const b of beats) {
    const bx = w - head - (now - (b.t + R_AT)) * speed;
    if (Math.abs(bx - x) < bd) {
      bd = Math.abs(bx - x);
      best = b;
    }
  }
  return best;
}
