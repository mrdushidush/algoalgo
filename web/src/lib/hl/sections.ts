// The platform's market sections after Algo ASAs (AlgoAlgo's own feed):
// which of Hyperliquid's markets each one lists, in what order, and under
// which sub-heading. The symbol search lists them by these; AlgoAlgo also
// gives each section a page of its own.

import type { HlMarket } from "./client";

export type SectionKey = "crypto" | "stonks" | "metals";

export type Section = {
  key: SectionKey | "more";
  label: string;
  /** In the section: what the search lists under its heading. */
  has: (m: HlMarket) => boolean;
  /** Also on the section's page, after the rest (more coins, by volume). */
  extra?: (m: HlMarket) => boolean;
  /** Smaller first; ties go to the busier market. */
  order: (m: HlMarket) => number;
  /** The sub-heading a market sits under on the section's page. */
  part: (m: HlMarket) => string;
};

const TOP_COIN = (m: HlMarket) => m.group === "crypto" && m.rank < 1000;
// Stonks opens with the two US indices (lists.ts OTHER's first two), then
// the companies by size, then the other indices and funds.
const US_INDEX = (m: HlMarket) => m.group === "index" && m.rank < 2;

export const SECTIONS: (Section & { key: SectionKey })[] = [
  {
    key: "crypto",
    label: "Crypto",
    has: TOP_COIN,
    extra: (m) => m.group === "crypto" && !TOP_COIN(m),
    order: (m) => (TOP_COIN(m) ? m.rank : 1000),
    part: (m) => (TOP_COIN(m) ? "The largest coins" : "More coins, by volume"),
  },
  {
    key: "stonks",
    label: "Stonks",
    has: (m) => m.group === "stock" || m.group === "index",
    order: (m) => (US_INDEX(m) ? m.rank : m.group === "stock" ? 10 + m.rank : 2000 + m.rank),
    part: (m) => (US_INDEX(m) ? "US indices" : m.group === "stock" ? "The largest US companies" : "Funds and world indices"),
  },
  {
    key: "metals",
    label: "Metals",
    has: (m) => m.group === "metal",
    order: (m) => m.rank,
    part: () => "Metals",
  },
];

/** Whatever else Hyperliquid lists: oil, currencies, smaller coins and stocks. */
export const MORE: Section = {
  key: "more",
  label: "More markets",
  has: (m) => !SECTIONS.some((s) => s.has(m)),
  order: (m) => -m.vol,
  part: () => "More markets",
};

/** The section whose page lists a market (null: only the search does). */
export function sectionOf(m: HlMarket): (Section & { key: SectionKey }) | null {
  return SECTIONS.find((s) => s.has(m) || s.extra?.(m)) ?? null;
}

/** A section's markets as its page lists them: the busier of a ticker on
 * several dexes only, in order, each with its sub-heading. */
export function sectionRows(s: Section, list: HlMarket[]): { part: string; m: HlMarket }[] {
  return list
    .filter((m) => !m.alt && (s.has(m) || s.extra?.(m)))
    .sort((a, b) => s.order(a) - s.order(b) || b.vol - a.vol)
    .map((m) => ({ part: s.part(m), m }));
}
