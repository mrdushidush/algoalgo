// Is the US stock market open? NYSE's regular session is 9:30 to 16:00 New
// York time on weekdays, less its holidays, and closes at 13:00 on its
// early-close days. Dates from NYSE Group's calendar (announced December
// 2025); past 2027 only weekends are known here. Stonks are perps: they
// trade around the clock, and this says when the real market is there too.

const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25",
  "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31",
  "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
]);
const EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26"]);

const NY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** New York's wall clock at an instant. */
function nyParts(ms: number) {
  const p: Record<string, number> = {};
  for (const x of NY.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = +x.value;
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

/** The instant New York's clock reads y-m-d h:min. */
function nyTime(y: number, m: number, d: number, h: number, min: number): number {
  let t = Date.UTC(y, m - 1, d, h, min);
  for (let i = 0; i < 2; i++) {
    const p = nyParts(t);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    t += Date.UTC(y, m - 1, d, h, min) - seen;
  }
  return t;
}

const dayKey = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** The session of a New York calendar day, or null if the market is shut. */
function session(y: number, m: number, d: number): { open: number; close: number } | null {
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const k = dayKey(y, m, d);
  if (wd === 0 || wd === 6 || HOLIDAYS.has(k)) return null;
  return { open: nyTime(y, m, d, 9, 30), close: nyTime(y, m, d, EARLY_CLOSE.has(k) ? 13 : 16, 0) };
}

export type UsMarket = { open: boolean; at: number; early: boolean };

/** Open now and when it closes, or closed and when it next opens (ms). */
export function usMarket(now = Date.now()): UsMarket {
  const p = nyParts(now);
  for (let i = 0; i < 10; i++) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    const [y, m, d] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
    const s = session(y, m, d);
    if (!s || now >= s.close) continue;
    if (now >= s.open) return { open: true, at: s.close, early: EARLY_CLOSE.has(dayKey(y, m, d)) };
    return { open: false, at: s.open, early: false };
  }
  return { open: false, at: now + 86_400_000, early: false };
}

/** "2h 14m", "38m", "3d 4h". */
export function untilText(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}
