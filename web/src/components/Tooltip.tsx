"use client";

import { useLayoutEffect, useRef, useState } from "react";

/** A tooltip that follows the pointer and stays on screen. */
export function Tooltip({ x, y, children }: { x: number; y: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x + 14, top: y + 14 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = x + 14, top = y + 14;
    if (left + w > window.innerWidth - 8) left = x - w - 14;
    if (top + h > window.innerHeight - 8) top = y - h - 14;
    setPos({ left, top });
  }, [x, y]);
  return (
    <div ref={ref} className="tip" style={pos} role="tooltip">
      {children}
    </div>
  );
}

export function TipRow({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="row">
      <span>{k}</span>
      <span className="num">{v}</span>
    </div>
  );
}
