const SUB = "₀₁₂₃₄₅₆₇₈₉";

export function fmtUsd(v: number | null | undefined): string {
  if (v == null || !isFinite(v)) return "$—";
  const a = Math.abs(v);
  const s = v < 0 ? "−" : "";
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${s}$${(a / 1e3).toFixed(1)}k`;
  if (a >= 100) return `${s}$${Math.round(a).toLocaleString("en-US")}`;
  if (a >= 0.01) return `${s}$${a.toFixed(2)}`;
  if (a === 0) return "$0";
  return `${s}<$0.01`;
}

export function fmtAmount(x: number): string {
  const a = Math.abs(x);
  if (a >= 1e12) return `${(x / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${(x / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `${(x / 1e3).toFixed(1)}k`;
  if (a >= 100) return Math.round(x).toLocaleString("en-US");
  if (a >= 1) return x.toFixed(2);
  if (a === 0) return "0";
  return smallNumber(x, 3);
}

/** 0.00000123 -> 0.0₅123, the way DEX screeners print tiny prices. */
export function smallNumber(x: number, sig: number): string {
  const a = Math.abs(x);
  const zeros = Math.floor(-Math.log10(a));
  if (zeros < 4) return x.toPrecision(sig).replace(/0+$/, "").replace(/\.$/, "");
  // The subscript counts the zeros after the point: 0.0₅123 = 0.00000123.
  const digits = Math.round(a * 10 ** (zeros + sig)).toString().slice(0, sig);
  const sub = String(zeros).split("").map((d) => SUB[+d]).join("");
  return `${x < 0 ? "−" : ""}0.0${sub}${digits}`;
}

export function fmtPrice(p: number | null | undefined): string {
  if (p == null || !isFinite(p)) return "—";
  if (p >= 1000) return `$${Math.round(p).toLocaleString("en-US")}`;
  if (p >= 1) return `$${p.toFixed(p >= 100 ? 2 : 3)}`;
  return `$${smallNumber(p, 4)}`;
}

export function fmtPct(c: number | null | undefined, digits = 1): string {
  if (c == null || !isFinite(c)) return "—";
  const v = c * 100;
  const a = Math.abs(v);
  const text = a >= 100 ? Math.round(a).toLocaleString("en-US") : a.toFixed(digits);
  // No sign on a change that rounds to nothing (a stablecoin's −0.0%).
  const s = /[1-9]/.test(text) ? (v > 0 ? "+" : "−") : "";
  return `${s}${text}%`;
}

export function fmtInt(n: number): string {
  return n.toLocaleString("en-US");
}

export function shortAddr(a: string | null | undefined): string {
  if (!a) return "?";
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

/**
 * An asset's ticker as the page shows it. Anyone can name a token "USDC":
 * one no public list vouches for carries its id ("USDC #4242").
 */
export function tickerOf(m: { ticker: string; listed: boolean } | null | undefined, id: number): string {
  if (!m || !m.ticker) return `#${id}`;
  return m.listed || m.ticker === `#${id}` ? m.ticker : `${m.ticker} #${id}`;
}

export function clock(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString("en-GB", { hour12: false });
}

export const TIER_ICON = ["", "", "🐬", "🦈", "🐋"];
export const TIER_NAME = ["shrimp", "fish", "dolphin", "shark", "whale"];

export function loraGroup(round: number, group: string): string {
  if (!group) return `https://lora.algokit.io/mainnet/block/${round}`;
  return `https://lora.algokit.io/mainnet/block/${round}/group/${encodeURIComponent(group)}`;
}

export function loraAsset(id: number): string {
  return `https://lora.algokit.io/mainnet/asset/${id}`;
}

export function loraAccount(a: string): string {
  return `https://lora.algokit.io/mainnet/account/${a}`;
}

/** How old something made at `ts` (unix s) is: "5 h", "12 days", "4 months", "6 years". */
export function fmtAge(ts: number | null | undefined, now: number): string {
  if (!ts) return "—";
  const h = Math.max(0, Math.floor((now - ts) / 3600));
  if (h < 48) return `${h} h`;
  const d = Math.floor(h / 24);
  if (d < 61) return `${d} days`;
  if (d < 730) return `${Math.floor(d / 30.44)} months`;
  return `${Math.floor(d / 365.25)} years`;
}
