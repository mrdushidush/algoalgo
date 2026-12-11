// The live feed's JSON, as adx/market/live.py builds it.

export type Meta = {
  id: number;
  ticker: string;
  name: string;
  decimals: number;
  listed: boolean;
  logo: string | null;
};

// Who an address is (adx/market/names.py), strongest kind first: our curated
// label (with its source), an account our code knows (Folks, Tinyman, Pact,
// our donations), a DEX pool, or the NFD (.algo) name its owner registered.
export type NameKind = "label" | "protocol" | "pool" | "nfd";

export type AddrName = {
  name: string;
  kind: NameKind;
  cat?: string; // label: exchange, foundation, company, fund, protocol, other
  src?: string; // label: the https link that ties the address to the name
};

export type AssetSum = {
  id: number;
  p: number | null; // price, USD
  pa: number | null; // price, ALGO
  d: number | null; // depth of its pricing pool, ALGO
  c1h: number | null;
  c5m: number | null;
  n: number; // swaps, last hour
  v: number; // volume USD, last hour
  b: number; // bought USD
  s: number; // sold USD
  spark: (number | null)[]; // 60 minute closes, oldest first
  last: number; // ts of its last trade
};

export type Side = "buy" | "sell" | "arb";

export type Trade = {
  id: number;
  r: number;
  ts: number;
  trader: string;
  bot: boolean;
  group: string;
  venues: string[];
  via: number | null;
  path: number[];
  in: [number, number];
  out: [number, number];
  base: number;
  quote: number;
  side: Side;
  price: number | null;
  usd: number | null;
  tier: number; // 0 shrimp .. 4 whale
  n: number; // identical trades collapsed into this row
  profit?: number;
  profitUsd?: number | null;
};

export type BlockSum = {
  round: number;
  ts: number;
  txns: number;
  swaps: number;
  usd: number;
  top: number; // largest trade tier in the block
  ev?: number; // chain events shown
};

// What happens between swaps (adx/decode/events.py): a big plain transfer,
// a Folks Finance liquidation, an xALGO mint or burn, a donation to us.
export type EventKind = "transfer" | "liquidation" | "mint" | "burn" | "donation";

export type ChainEvent = {
  id: number;
  r: number;
  ts: number;
  kind: EventKind;
  actor: string;
  bot: boolean;
  group: string;
  asset: number;
  amount: number;
  usd: number | null;
  tier: number;
  to?: string; // transfer
  loan?: string; // liquidation: the loan type
  escrow?: string | null;
  via?: number | null; // liquidation through a contract
};

export type Totals = {
  swaps: number;
  trades: number;
  volume: number;
  traders: number;
  bots: number;
  arbs: number;
  arbUsd: number;
  biggest: Trade | null;
};

// People on the page (adx/social.py): here now, focused on each asset now,
// who ever watched each asset, and likes.
export type Social = {
  online: number;
  watching: Record<string, number>;
  watchers: Record<string, number>;
  likes: Record<string, number>;
};

export type Donation = {
  id: number;
  r: number;
  ts: number;
  sender: string;
  asset: number;
  amount: number;
  usd: number | null;
};

// The Support panel: where donations go and what came in. null: no address set.
export type Donate = {
  address: string;
  raisedAlgo: number;
  raisedUsd: number;
  supporters: number;
  count: number;
  recent: Donation[];
} | null;

export type Snapshot = {
  t: "snapshot";
  round: number;
  ts: number;
  algoUsd: number | null;
  algo: AssetSum;
  blocks: BlockSum[];
  trades: Trade[];
  events?: ChainEvent[];
  assets: Record<string, AssetSum>;
  meta: Record<string, Meta>;
  totals: Totals;
  warming?: boolean;
  social?: Social;
  donate?: Donate;
  names?: Record<string, AddrName>;
};

export type BlockEvent = BlockSum & {
  t: "block";
  algoUsd: number | null;
  algo: AssetSum;
  trades: Trade[];
  events?: ChainEvent[];
  assets: Record<string, AssetSum>;
  meta: Record<string, Meta>;
  totals: Totals;
  full: boolean;
  social?: Social;
  names?: Record<string, AddrName>;
};

export const ALGO = 0;
// What the server takes as $1 (adx/market/assets.py). Not USDt: it trades
// below its peg on Algorand, so it's an asset like any other.
export const USD_STABLES = new Set([31566704]);
