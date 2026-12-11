"use client";

// An address as the page prints it: who it is when the server knows
// (adx/market/names.py), else its first and last four characters. Each kind
// looks its own way, and hovering says where the name comes from: our
// curated labels cite a source; an NFD (.algo) name is whatever its owner
// registered, so it's marked as self-registered. The full address is always
// in the tooltip. A name that arrives later (an NFD lookup) fills in by itself.

import { shortAddr } from "@/lib/format";
import { live, useLive } from "@/lib/store";
import type { AddrName } from "@/lib/types";

const CATEGORY: Record<string, string> = {
  exchange: "exchange",
  foundation: "foundation",
  company: "company",
  fund: "fund",
  protocol: "protocol",
};

export function nameTitle(a: string, n: AddrName | undefined): string {
  if (!n) return a;
  switch (n.kind) {
    case "label": {
      const cat = n.cat && CATEGORY[n.cat] ? ` (${CATEGORY[n.cat]})` : "";
      return `${n.name}${cat}\nSource: ${n.src ?? "?"}\n${a}`;
    }
    case "nfd":
      return `${n.name}: an NFD name the owner of this address registered. Anyone can register any name; AlgoAlgo doesn't check who they are.\n${a}`;
    case "pool":
      return `${n.name}\n${a}`;
    default:
      return `${n.name}: an account AlgoAlgo knows from the protocol's own contracts.\n${a}`;
  }
}

export function Addr({ a }: { a: string | null | undefined }) {
  const n = useLive((s) => (a ? s.names[a] : undefined));
  if (!a) return <>?</>;
  if (!n) return <span title={a}>{shortAddr(a)}</span>;
  return (
    <span className={`aname nm-${n.kind}`} title={nameTitle(a, n)}>
      {n.name}
    </span>
  );
}

/** For plain text (toasts): the name if one is known now, else the short form. */
export function addrText(a: string | null | undefined): string {
  if (!a) return "?";
  return live.state.names[a]?.name ?? shortAddr(a);
}
