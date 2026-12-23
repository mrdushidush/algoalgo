"""The live market: what the page shows, kept in memory and updated per block.

Swaps become trades: the swaps one trader makes in one group (or one
top-level txn) that chain (A->B, B->C) are one routed trade; parallel legs
with the same assets (a split across venues) are one trade too; a route
that ends in the asset it started with is an arbitrage cycle. Identical
trades by the same trader in the same block collapse into one row (x8).

Every asset that traded in the last hour has minute buckets of swaps,
volume (buys and sells) and its closing price, for the hot list, the pond
and the sparklines. Time is chain time (block timestamps), so a replay
builds the same state as watching live.
"""

import math
from collections import Counter, deque
from dataclasses import dataclass, field

from adx.decode.events import Event
from adx.decode.swap import PROTOCOL_NAMES, Swap
from adx.market.assets import ALGO, LSTS, USD_STABLES, AssetBook
from adx.market.prices import Prices
from adx.social import DONATION_MIN_USD

WINDOW_MIN = 60
# A trader with this many swaps in the window is labelled a bot.
BOT_SWAPS_PER_HOUR = 40
# USD size tiers: shrimp, fish, dolphin, shark, whale.
TIERS = (10, 100, 1_000, 5_000)
MAX_TRADES = 400
MAX_BLOCKS = 120
# Chain events (adx.decode.events) shown with the trades: every Folks
# liquidation, xALGO mints and burns from EVENT_LST_USD, plain transfers
# from EVENT_TRANSFER_USD (12-04 midday: ~4 a minute were worth $1k+,
# ~1.25 a minute $10k+). Assets without a price are never shown.
EVENT_TRANSFER_USD = 2_500
EVENT_LST_USD = 500
# In a lull: after LULL_BLOCKS blocks in a row that put nothing on the
# tape, a block with nothing else to show shows its biggest transfer from
# EVENT_LULL_USD. Small transfers fill a gap (12-04 afternoon: none above
# $2.5k for minutes, $1-2.5k ones in between) without crowding a busy tape.
EVENT_LULL_USD = 1_000
LULL_BLOCKS = 2
MAX_EVENTS = 200
# What the page can show prices in besides USD and ALGO (web/src/lib/denom.ts):
# FOLKS, goBTC as BTC, goETH as ETH, Wrapped SOL as SOL. Their closes are
# taken every block, traded or not, and every block message carries them,
# so the page always has a current rate and an hour of history to convert by.
DENOM_ASSETS = frozenset({3203964481, 386192725, 386195940, 887648583})


def tier(usd: float | None) -> int:
    if usd is None:
        return 0
    return sum(usd >= t for t in TIERS)


def quote_rank(asset: int) -> int:
    if asset in USD_STABLES:
        return 0
    if asset == ALGO:
        return 1
    if asset in LSTS:
        return 2
    return 3


def swap_usd(prices: Prices, s: Swap) -> float | None:
    """A swap's value in USD: by its leg with the deepest price, capped at
    that depth (Prices.value_usd)."""
    return prices.value_usd(((s.asset_in, s.amount_in), (s.asset_out, s.amount_out)))


# The pond's longer periods (web Pond.tsx: 24h and 1w) come from stored
# candles, not from this module's hour: the assets with the most volume over
# the day and over the week, ALGO and the denominations always in (the page
# converts every change by theirs).
WINDOW_TOP = 150


def _sig(x: float | None) -> float | None:
    return None if x is None or not math.isfinite(x) else float(f"{x:.6g}")


def window_view(stats: dict[int, dict], prices: Prices, assets: AssetBook, now: int) -> dict:
    """Store.window_stats as the page reads it: per asset, its price and
    pricing pool's depth now, and over the last day and week its USD close
    before then, its swaps, volume, buys and sells (USD)."""
    def top(key: str) -> list[int]:
        ids = [a for a, st in stats.items() if st.get(key, 0) > 0 and a not in USD_STABLES]
        return sorted(ids, key=lambda a: -stats[a][key])[:WINDOW_TOP]

    keep = set(top("v1d")) | set(top("v7d")) | (({ALGO} | DENOM_ASSETS) & stats.keys())
    rows = []
    for a in sorted(keep, key=lambda a: (-stats[a].get("v7d", 0.0), a)):
        st = stats[a]
        pr = prices.price(a)
        row = {
            "id": a,
            "p": _sig(pr.usd) if pr else None,
            "pa": _sig(pr.algo) if pr else None,
            "d": round(pr.depth_algo, 1) if pr and math.isfinite(pr.depth_algo) else None,
        }
        for name, k in (("day", "1d"), ("week", "7d")):
            then = st.get(f"p{k}")
            row[name] = {
                "then": _sig(then[0]) if then else None,
                "n": int(st.get(f"n{k}", 0)),
                **{f: round(st.get(f"{f}{k}", 0.0), 2) for f in ("v", "b", "s")},
            }
        rows.append(row)
    meta = {a: m.public() for a in sorted(keep) if (m := assets.get(a)) is not None}
    return {"ts": now, "assets": rows, "meta": meta}


@dataclass
class Bucket:
    n: int = 0
    vol: float = 0.0
    buy: float = 0.0
    sell: float = 0.0
    close: float | None = None


@dataclass
class AssetStats:
    id: int
    buckets: dict[int, Bucket] = field(default_factory=dict)
    last_ts: int = 0
    price_usd: float | None = None
    price_algo: float | None = None
    depth_algo: float = 0.0

    def bucket(self, minute: int) -> Bucket:
        b = self.buckets.get(minute)
        if b is None:
            b = self.buckets[minute] = Bucket()
        return b

    def prune(self, now_min: int) -> None:
        # Keep one bucket older than the window: the price an hour ago.
        old = sorted(m for m in self.buckets if m <= now_min - WINDOW_MIN)
        for m in old[:-1]:
            del self.buckets[m]

    def summary(self, now_min: int) -> dict:
        lo = now_min - WINDOW_MIN
        n = vol = buy = sell = 0.0
        spark: list[float | None] = []
        price_then = None
        last = None
        for m in sorted(self.buckets):
            b = self.buckets[m]
            if m <= lo:
                if b.close is not None:
                    price_then = b.close
                continue
            n += b.n
            vol += b.vol
            buy += b.buy
            sell += b.sell
        for m in range(lo + 1, now_min + 1):
            b = self.buckets.get(m)
            if b is not None and b.close is not None:
                last = b.close
                if price_then is None:
                    price_then = b.close  # first price we have in the window
            spark.append(last)
        p5 = next((x for x in reversed(spark[:-5]) if x is not None), None)
        now = self.price_usd
        return {
            "id": self.id,
            "p": now,
            "pa": self.price_algo,
            "d": round(self.depth_algo, 1) if math.isfinite(self.depth_algo) else None,
            "c1h": (now / price_then - 1) if now and price_then else None,
            "c5m": (now / p5 - 1) if now and p5 else None,
            "n": int(n),
            "v": round(vol, 2),
            "b": round(buy, 2),
            "s": round(sell, 2),
            "spark": [None if x is None else float(f"{x:.6g}") for x in spark],
            "last": self.last_ts,
        }


@dataclass
class Trade:
    trader: str
    group: str
    round: int
    ts: int
    offset: int
    path: list[int]
    amount_in: int
    amount_out: int
    venues: set[str]
    via: int | None
    swaps: list[Swap]
    count: int = 1
    # A route's last hop: what the hop before it put out, what the last hop
    # took of that, and what the whole route took in to make it.
    made: int = 0
    took: int = 0
    full_in: int = 0

    @property
    def asset_in(self) -> int:
        return self.path[0]

    @property
    def asset_out(self) -> int:
        return self.path[-1]

    def next_hop(self, s: Swap) -> bool:
        """Take `s` as this trade's next hop, if it spends what came out."""
        if (s.asset_in != self.asset_out or self.asset_in == self.asset_out
                or s.amount_in > self.amount_out * (1 + HOP_SLACK)):
            return False
        self.made, self.took, self.full_in = self.amount_out, s.amount_in, self.amount_in
        self.path.append(s.asset_out)
        self.amount_out = s.amount_out
        self._scale_in()
        return True

    def split_leg(self, s: Swap) -> bool:
        """Take `s` as another leg of this trade's last (or only) hop."""
        if (s.asset_in, s.asset_out) != tuple(self.path[-2:]):
            return False
        if len(self.path) == 2:
            self.amount_in += s.amount_in
        elif self.took + s.amount_in > self.made * (1 + HOP_SLACK):
            return False
        else:
            self.took += s.amount_in
            self._scale_in()
        self.amount_out += s.amount_out
        return True

    def _scale_in(self) -> None:
        """A route whose last hop took only part of what the hop before it
        made counts that part of its input: the rest went another way."""
        part = self.took < self.made * (1 - HOP_SLACK)
        self.amount_in = self.full_in * self.took // self.made if part else self.full_in


# A hop may spend this much more or less than the hop before it put out
# (fees, dust, the trader's own balance) and still be the same route.
HOP_SLACK = 0.02


def assemble(swaps: list[Swap]) -> list[Trade]:
    """Group a block's swaps into trades (see module doc), in block order."""
    by_key: dict[tuple, list[Swap]] = {}
    for s in swaps:
        key = (s.group or f"t{s.top_index}", s.trader)
        by_key.setdefault(key, []).append(s)
    trades: list[Trade] = []
    for (group, trader), ss in by_key.items():
        cur: Trade | None = None
        for s in ss:
            venue = PROTOCOL_NAMES.get(s.protocol_id, "?")
            if cur is not None and (cur.next_hop(s) or cur.split_leg(s)):
                cur.venues.add(venue)
                cur.swaps.append(s)
                continue
            cur = Trade(trader, group, s.round, s.timestamp, s.offset,
                        [s.asset_in, s.asset_out], s.amount_in, s.amount_out,
                        {venue}, s.via_app, [s])
            trades.append(cur)
    trades.sort(key=lambda t: t.offset)
    return trades


def collapse(trades: list[Trade]) -> list[Trade]:
    """One row for identical trades by one trader in one block (x N)."""
    out: list[Trade] = []
    seen: dict[tuple, Trade] = {}
    for t in trades:
        if t.asset_in == t.asset_out:
            out.append(t)
            continue
        key = (t.trader, tuple(t.path))
        prev = seen.get(key)
        if prev is None:
            seen[key] = t
            out.append(t)
        else:
            prev.amount_in += t.amount_in
            prev.amount_out += t.amount_out
            prev.count += t.count
            prev.venues |= t.venues
            prev.swaps.extend(t.swaps)
    return out


class LiveMarket:
    def __init__(self, assets: AssetBook, prices: Prices):
        self.assets = assets
        self.prices = prices
        self.trades: deque[dict] = deque(maxlen=MAX_TRADES)
        self.events: deque[dict] = deque(maxlen=MAX_EVENTS)
        self.blocks: deque[dict] = deque(maxlen=MAX_BLOCKS)
        self.stats: dict[int, AssetStats] = {}
        # Assets that haven't traded for an hour: (minute, USD price) as they
        # were left. The next trade's 1h change is against that, not against
        # the first price after it.
        self.closes: dict[int, tuple[int, float]] = {}
        self.algo: AssetStats = AssetStats(ALGO)
        self.traders: dict[int, Counter] = {}     # minute -> swaps per trader
        self.arb_traders: dict[str, int] = {}     # trader -> ts of their last cycle
        self.biggest: dict[int, dict] = {}        # minute -> its biggest trade
        self.minutes: dict[int, Counter] = {}     # minute -> market totals
        self.round = 0
        self.ts = 0
        self._minute = 0
        self._still = 0                           # blocks in a row that showed nothing

    def seed(self, ts: int) -> None:
        """Note every asset's price before the block at `ts`, the first one
        to be replayed: the pools must stand as they did then."""
        for aid in list(self.prices.pools.by_asset):
            p = self.prices.price(aid)
            if p is not None:
                self.closes[aid] = (ts // 60 - 1, p.usd)

    def _stat(self, aid: int) -> AssetStats:
        st = self.stats.get(aid)
        if st is None:
            st = self.stats[aid] = AssetStats(aid)
            was = self.closes.pop(aid, None)
            if was is not None:
                st.bucket(was[0]).close = was[1]
        return st

    # -- per block ------------------------------------------------------

    def on_block(self, rnd: int, ts: int, txns: int, swaps: list[Swap],
                 events: list[Event] = ()) -> dict:
        self.round, self.ts = rnd, ts
        minute = ts // 60
        new_minute = minute != self._minute
        self._minute = minute

        counts = self.traders.setdefault(minute, Counter())
        for s in swaps:
            counts[s.trader] += 1
        mt = self.minutes.setdefault(minute, Counter())
        mt["swaps"] += len(swaps)

        trades = collapse(assemble(swaps))
        touched: set[int] = set()
        rows = []
        block_usd = 0.0
        for t in trades:
            row = self._trade_row(t)
            rows.append(row)
            mt["trades"] += t.count
            if row["side"] == "arb":
                mt["arbs"] += 1
                mt["arbUsd"] += row.get("profitUsd") or 0.0
            # Volume as DEX trackers count it: every swap in every pool.
            for s in t.swaps:
                touched.update((s.asset_in, s.asset_out))
                usd = self._count_swap(s, minute)
                if usd:
                    block_usd += usd
                    mt["vol"] += usd
            if row["side"] == "arb":
                self.arb_traders[t.trader] = ts
            b = self.biggest.get(minute)
            if row["usd"] and row["side"] != "arb" and (b is None or row["usd"] > b["usd"]):
                self.biggest[minute] = row

        # Closing prices of everything that traded, after the block's swaps
        # (and of the assets the page converts prices into).
        for aid in touched | {ALGO} | DENOM_ASSETS:
            st = self.algo if aid == ALGO else self._stat(aid)
            p = self.prices.price(aid)
            if p is not None:
                st.price_usd, st.price_algo, st.depth_algo = p.usd, p.algo, p.depth_algo
                st.bucket(minute).close = p.usd
            if aid in touched:
                st.last_ts = ts

        self.trades.extend(rows)
        ev_rows = [r for r in map(self._event_row, events) if r is not None]
        if not rows and not ev_rows and self._still >= LULL_BLOCKS:
            small = [r for e in events if e.kind == "transfer"
                     if (r := self._event_row(e, EVENT_LULL_USD)) is not None]
            if small:
                ev_rows = [max(small, key=lambda r: r["usd"])]
        self._still = 0 if rows or ev_rows else self._still + 1
        self.events.extend(ev_rows)
        block = {
            "round": rnd, "ts": ts, "txns": txns, "swaps": len(swaps),
            "usd": round(block_usd, 2), "top": max((r["tier"] for r in rows), default=0),
            "ev": len(ev_rows),
        }
        self.blocks.append(block)
        if new_minute:
            self._prune(minute)

        # A new minute moves every asset's hour window: send them all.
        # The dollar coins too, for their own pages: the page's lists leave
        # them out themselves.
        assets = (set(self.stats) if new_minute else touched | DENOM_ASSETS) - {ALGO}
        return {
            "t": "block",
            **block,
            "algoUsd": self.prices.algo_usd,
            "algo": self.algo.summary(minute),
            "trades": rows,
            "events": ev_rows,
            "assets": {a: self.stats[a].summary(minute) for a in assets if a in self.stats},
            "meta": self._meta({a for r in rows for a in r["path"]} | {e["asset"] for e in ev_rows}),
            "totals": self.totals(),
            "full": new_minute,  # the client should take a fresh hot list
        }

    def _count_swap(self, s: Swap, minute: int) -> float | None:
        usd = self._swap_usd(s)
        for aid, bought in ((s.asset_out, True), (s.asset_in, False)):
            st = self._stat(aid) if aid != ALGO else self.algo
            b = st.bucket(minute)
            b.n += 1
            if usd:
                b.vol += usd
                if bought:
                    b.buy += usd
                else:
                    b.sell += usd
        return usd

    def _swap_usd(self, s: Swap) -> float | None:
        return swap_usd(self.prices, s)

    def _event_row(self, e: Event, transfer_usd: float = EVENT_TRANSFER_USD) -> dict | None:
        """An event as the page shows it, or None when it is too small to
        show (or can't be valued)."""
        usd = self.prices.value_usd(((e.asset, e.amount),)) if e.amount else None
        if e.kind == "transfer" and (usd is None or usd < transfer_usd):
            return None
        if e.kind in ("mint", "burn") and (usd is None or usd < EVENT_LST_USD):
            return None
        # Every donation is shown (thank you!), but not dust, and only in
        # ALGO or a listed asset (adx.ingest counts the same ones).
        if e.kind == "donation" and (not self.assets.vouched(e.asset)
                                     or (usd is not None and usd < DONATION_MIN_USD)):
            return None
        row = {
            "id": e.offset,
            "r": e.round,
            "ts": e.ts,
            "kind": e.kind,
            "actor": e.actor,
            "bot": self.is_bot(e.actor),
            "group": e.group,
            "asset": e.asset,
            "amount": self._units(e.asset, e.amount),
            "usd": round(usd, 2) if usd is not None else None,
            "tier": tier(usd) if usd is not None else 0,
        }
        if e.to:
            row["to"] = e.to
        row.update(e.extra)
        return row

    def _units(self, aid: int, amount: int) -> float:
        a = self.assets.get(aid)
        return amount / 10 ** (a.decimals if a else 0)

    def _trade_row(self, t: Trade) -> dict:
        a_in, a_out = t.asset_in, t.asset_out
        amt_in, amt_out = self._units(a_in, t.amount_in), self._units(a_out, t.amount_out)
        arb = a_in == a_out
        if arb:
            base = quote = a_in
            side = "arb"
        else:
            rin, rout = quote_rank(a_in), quote_rank(a_out)
            if rin == rout:
                pin, pout = self.prices.price(a_in), self.prices.price(a_out)
                din = pin.depth_algo if pin else 0
                dout = pout.depth_algo if pout else 0
                quote = a_in if din >= dout else a_out
            else:
                quote = a_in if rin < rout else a_out
            base = a_out if quote == a_in else a_in
            side = "buy" if base == a_out else "sell"
        usd = self.prices.value_usd(((a_in, t.amount_in), (a_out, t.amount_out)))
        base_amt = amt_out if base == a_out else amt_in
        quote_amt = amt_in if base == a_out else amt_out
        row = {
            "id": t.offset,
            "r": t.round,
            "ts": t.ts,
            "trader": t.trader,
            "bot": self.is_bot(t.trader),
            "group": t.group,
            "venues": sorted(t.venues),
            "via": t.via,
            "path": t.path,
            "in": [a_in, amt_in],
            "out": [a_out, amt_out],
            "base": base,
            "quote": quote,
            "side": side,
            "price": (quote_amt / base_amt) if base_amt and not arb else None,
            "usd": round(usd, 2) if usd is not None else None,
            "tier": tier(usd) if not arb else 0,
            "n": t.count,
        }
        if arb:
            profit = amt_out - amt_in
            row["profit"] = profit
            p = self.prices.price(a_in)
            row["profitUsd"] = round(profit * p.usd, 4) if p else None
        return row

    def is_bot(self, trader: str) -> bool:
        if trader in self.arb_traders:
            return True
        lo = self._minute - WINDOW_MIN
        n = sum(c.get(trader, 0) for m, c in self.traders.items() if m > lo)
        return n >= BOT_SWAPS_PER_HOUR

    def _prune(self, minute: int) -> None:
        lo = minute - WINDOW_MIN
        for m in [m for m in self.traders if m <= lo]:
            del self.traders[m]
        for m in [m for m in self.biggest if m <= lo]:
            del self.biggest[m]
        for m in [m for m in self.minutes if m <= lo]:
            del self.minutes[m]
        cutoff = self.ts - WINDOW_MIN * 60
        self.arb_traders = {k: v for k, v in self.arb_traders.items() if v > cutoff}
        for aid in list(self.stats):
            st = self.stats[aid]
            st.prune(minute)
            if st.last_ts <= cutoff and not any(m > lo for m in st.buckets):
                if st.price_usd is not None:
                    self.closes[aid] = (max(st.buckets, default=lo), st.price_usd)
                del self.stats[aid]
        self.algo.prune(minute)

    # -- views ----------------------------------------------------------

    def _meta(self, ids) -> dict:
        out = {}
        for i in ids:
            a = self.assets.get(i)
            if a is not None:
                out[i] = a.public()
        return out

    def totals(self) -> dict:
        """The market over the last hour."""
        lo = self._minute - WINDOW_MIN
        agg = Counter()
        for m, mt in self.minutes.items():
            if m > lo:
                agg.update(mt)
        traders: set[str] = set()
        swaps_by: Counter = Counter()
        for m, c in self.traders.items():
            if m > lo:
                traders.update(c)
                swaps_by.update(c)
        bots = {t for t, n in swaps_by.items() if n >= BOT_SWAPS_PER_HOUR} | set(self.arb_traders)
        big = max((b for m, b in self.biggest.items() if m > lo),
                  key=lambda r: r["usd"], default=None)
        return {
            "swaps": int(agg["swaps"]),
            "trades": int(agg["trades"]),
            "volume": round(agg["vol"], 2),
            "traders": len(traders),
            "bots": len(bots & traders),
            "arbs": int(agg["arbs"]),
            "arbUsd": round(agg["arbUsd"], 4),
            "biggest": big,
        }

    def snapshot(self) -> dict:
        minute = self._minute
        ids = (set(self.stats) | {a for r in self.trades for a in r["path"]}
               | {e["asset"] for e in self.events})
        return {
            "t": "snapshot",
            "round": self.round,
            "ts": self.ts,
            "algoUsd": self.prices.algo_usd,
            "algo": self.algo.summary(minute),
            "blocks": list(self.blocks),
            "trades": list(self.trades)[-200:],
            "events": list(self.events)[-100:],
            "assets": {a: st.summary(minute) for a, st in self.stats.items()},
            "meta": self._meta(ids),
            "totals": self.totals(),
        }
