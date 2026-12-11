"use client";

// A short confetti burst over the page, for a donation landing. One canvas,
// removed when the last piece falls; nothing at all with reduced motion.

const COLORS = ["#2a66f5", "#9887ef", "#00b894", "#f5b83d", "#ff5a5f", "#ff7ab6"];

export function confetti(pieces = 140) {
  if (typeof window === "undefined") return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const c = document.createElement("canvas");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = window.innerWidth;
  const h = window.innerHeight;
  c.width = w * dpr;
  c.height = h * dpr;
  Object.assign(c.style, { position: "fixed", inset: "0", width: "100%", height: "100%", pointerEvents: "none", zIndex: "90" });
  document.body.appendChild(c);
  const ctx = c.getContext("2d")!;
  ctx.scale(dpr, dpr);
  // Two bursts from the bottom corners, toward the middle.
  const bits = Array.from({ length: pieces }, (_, i) => {
    const left = i % 2 === 0;
    const angle = (left ? -60 : -120) * (Math.PI / 180) + (Math.random() - 0.5) * 0.9;
    const speed = 9 + Math.random() * 9;
    return {
      x: left ? 0 : w,
      y: h * 0.85,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      r: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.3,
      s: 5 + Math.random() * 6,
      color: COLORS[i % COLORS.length],
      heart: Math.random() < 0.18,
    };
  });
  const t0 = performance.now();
  const frame = (now: number) => {
    const age = now - t0;
    ctx.clearRect(0, 0, w, h);
    let alive = 0;
    for (const b of bits) {
      b.vy += 0.32;
      b.vx *= 0.985;
      b.x += b.vx;
      b.y += b.vy;
      b.r += b.vr;
      if (b.y > h + 20) continue;
      alive++;
      ctx.save();
      ctx.globalAlpha = age > 2600 ? Math.max(0, 1 - (age - 2600) / 600) : 1;
      ctx.translate(b.x, b.y);
      ctx.rotate(b.r);
      ctx.fillStyle = b.color;
      if (b.heart) {
        ctx.font = `${b.s * 2}px system-ui`;
        ctx.fillText("♥", -b.s / 2, b.s / 2);
      } else {
        ctx.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2);
      }
      ctx.restore();
    }
    if (alive && age < 3200) requestAnimationFrame(frame);
    else c.remove();
  };
  requestAnimationFrame(frame);
}
