// A 1-hour sparkline: a 2px line, a wash under it, an end dot. The value it
// ends on is printed beside it by the caller. Without a stroke it takes its
// direction's color (up or down, ink when flat), as on Vestige: a line in
// the green accent would read as "up" whichever way it went.

export function Sparkline({
  values,
  width = 96,
  height = 28,
  stroke,
}: {
  values: (number | null)[];
  width?: number;
  height?: number;
  stroke?: string;
}) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] != null);
  if (pts.length < 2) return <svg width={width} height={height} aria-hidden />;
  let lo = Infinity, hi = -Infinity;
  for (const [, v] of pts) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  if (hi === lo) {
    hi += Math.abs(hi) * 0.001 || 1;
    lo -= Math.abs(lo) * 0.001 || 1;
  }
  const n = values.length - 1 || 1;
  const pad = 4;
  const x = (i: number) => pad + (i / n) * (width - pad * 2);
  const y = (v: number) => pad + (1 - (v - lo) / (hi - lo)) * (height - pad * 2);
  const d = pts.map(([i, v], k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const last = pts[pts.length - 1];
  if (!stroke) stroke = last[1] > pts[0][1] ? "var(--up)" : last[1] < pts[0][1] ? "var(--down)" : "var(--ink-2)";
  const area = `${d}L${x(last[0]).toFixed(1)},${height}L${x(pts[0][0]).toFixed(1)},${height}Z`;
  return (
    <svg width={width} height={height} aria-hidden style={{ overflow: "visible", display: "block" }}>
      <path d={area} fill={stroke} opacity={0.1} />
      <path d={d} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={x(last[0])} cy={y(last[1])} r={3} fill={stroke} stroke="var(--surface)" strokeWidth={2} />
    </svg>
  );
}
