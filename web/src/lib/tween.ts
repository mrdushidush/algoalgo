"use client";

// Numbers that glide: a value eases from where it was to its new target
// (ease-out cubic), so tiles and prices count up instead of snapping.

import { useEffect, useRef, useState } from "react";

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function useTween(target: number | null | undefined, ms = 700): number | null {
  const [v, setV] = useState<number | null>(target ?? null);
  const cur = useRef<number | null>(target ?? null);
  useEffect(() => {
    if (target == null || !isFinite(target)) {
      cur.current = null;
      setV(null);
      return;
    }
    const from = cur.current;
    if (from == null || from === target || reducedMotion() || document.hidden) {
      cur.current = target;
      setV(target);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms);
      const e = 1 - (1 - k) ** 3;
      const x = from + (target - from) * e;
      cur.current = x;
      setV(x);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}
