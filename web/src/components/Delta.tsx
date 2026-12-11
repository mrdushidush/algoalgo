import { fmtPct } from "@/lib/format";

/** A signed change: the glyph carries the color, the number stays in ink. */
export function Delta({ c, digits = 1 }: { c: number | null | undefined; digits?: number }) {
  if (c == null || !isFinite(c)) return <span className="delta faint">—</span>;
  const flat = Math.abs(c) < 0.0005;
  const glyph = flat ? "·" : c > 0 ? "▲" : "▼";
  const cls = flat ? "faint" : c > 0 ? "up-glyph" : "down-glyph";
  return (
    <span className="delta num">
      <span className={cls}>{glyph}</span> {fmtPct(c, digits)}
    </span>
  );
}
