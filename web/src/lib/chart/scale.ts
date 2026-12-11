// Axis ticks for the chart: round prices (linear or log) and round times.
// Pure, like indicators.ts.

/** Round values between lo and hi, about `count` of them (1, 2, 2.5 or 5 × 10^k apart). */
export function niceTicks(lo: number, hi: number, count = 5): number[] {
  if (!(hi > lo) || !isFinite(lo) || !isFinite(hi)) return [];
  const raw = (hi - lo) / Math.max(1, count);
  const mag = 10 ** Math.floor(Math.log10(raw));
  const f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) {
    // Float drift (0.30000000000000004) would print as noise.
    out.push(Number(v.toPrecision(12)));
    if (out.length > 50) break;
  }
  return out;
}

/** Ticks for a log scale: 1-2-5 per decade over wide ranges, else round
 * linear ticks (on a narrow range a log scale looks linear anyway). */
export function logTicks(lo: number, hi: number, count = 5): number[] {
  if (!(lo > 0) || !(hi > lo)) return [];
  if (hi / lo < 4) return niceTicks(lo, hi, count);
  const out: number[] = [];
  const mults = hi / lo > 1e3 ? [1] : hi / lo > 30 ? [1, 3] : [1, 2, 5];
  for (let e = Math.floor(Math.log10(lo)); e <= Math.ceil(Math.log10(hi)); e++) {
    for (const m of mults) {
      const v = Number((m * 10 ** e).toPrecision(12));
      if (v >= lo && v <= hi) out.push(v);
    }
  }
  return out.length >= 2 ? out : niceTicks(lo, hi, count);
}

const TIME_STEPS = [
  60, 120, 300, 600, 900, 1800,
  3600, 7200, 3 * 3600, 4 * 3600, 6 * 3600, 12 * 3600,
  86400, 2 * 86400, 7 * 86400, 14 * 86400,
  30 * 86400, 91 * 86400, 182 * 86400, 365 * 86400, // 1, 3, 6 and 12 months
];

/** Round times between t0 and t1 at least `minSecs` apart, in the viewer's
 * own clock (an hour boundary in their time zone, midnight theirs too). */
export function timeTicks(t0: number, t1: number, minSecs: number): { t: number; step: number }[] {
  const step = TIME_STEPS.find((s) => s >= minSecs) ?? TIME_STEPS[TIME_STEPS.length - 1];
  const out: { t: number; step: number }[] = [];
  if (!(t1 > t0)) return out;
  const tz = new Date(t0 * 1000).getTimezoneOffset() * 60; // seconds behind UTC
  if (step < 86400) {
    for (let t = Math.ceil((t0 - tz) / step) * step + tz; t <= t1; t += step) {
      out.push({ t, step });
      if (out.length > 200) break;
    }
    return out;
  }
  // Days and more: local midnights, every `step / 86400` days; from a
  // month up, the first of every 1, 3, 6 or 12 months (quarters on Jan, Apr…).
  const d = new Date(t0 * 1000);
  d.setHours(0, 0, 0, 0);
  const days = Math.round(step / 86400);
  const months = days >= 365 ? 12 : days >= 182 ? 6 : days >= 91 ? 3 : days >= 30 ? 1 : 0;
  while (d.getTime() / 1000 < t0) d.setDate(d.getDate() + 1);
  if (months) {
    d.setDate(1);
    d.setMonth(Math.floor(d.getMonth() / months) * months);
  }
  while (d.getTime() / 1000 <= t1 && out.length < 200) {
    if (d.getTime() / 1000 >= t0) out.push({ t: d.getTime() / 1000, step });
    if (months) d.setMonth(d.getMonth() + months);
    else d.setDate(d.getDate() + days);
  }
  return out;
}
