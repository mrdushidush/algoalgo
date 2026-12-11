"""One asset priced in another (ETH in BTC, ALGO in BTC): a pair's candles,
built from the two assets' stored candles, as an exchange quotes a cross
rate. Both are taken in ALGO, so ALGO is exactly 1 on either side.

A pair candle at `secs` is made from both assets' candles one size finer
(5m from 1m, 1h from 5m, 1d from 1h; 1m from 1m). At each finer bucket's
start and end both prices are known, so the pair's price there is exact,
and its open and close are. Inside a finer bucket each asset's high and low
are stored, but not when they came:
- one of the two held still in it (it didn't trade, or it's ALGO): the
  pair's high and low are exact, the other's high and low against that
  held price;
- both traded: the pair's high is taken at both highs together and its low
  at both lows. Assets that move together, as coins do in a crash, make
  their extremes together; the other way (one's high over the other's low)
  would draw wicks no trade made.
The high and low never sit inside the open and close.
"""

# The finer interval a pair's candles are built from.
FINER = {60: 60, 300: 60, 3600: 300, 86400: 3600}


def _pos(*xs) -> bool:
    return all(x is not None and x > 0 for x in xs)


def pair_candles(base: list[dict], quote: list[dict], secs: int, start: int) -> list[dict]:
    """`base` in `quote`, from both assets' finer candles (Store.candle_rows:
    oldest first, the first may be before `start`, the price going in).
    One {t, o, h, l, c, v, n} per `secs` bucket from `start` on in which
    either asset traded: prices in the quote, `v` the base's volume valued
    in the quote, `n` the base's swaps. Buckets before both have a price are
    left out."""
    by_b = {r["t"]: r for r in base}
    by_q = {r["t"]: r for r in quote}
    a = b = None   # each one's last close, in ALGO
    out: list[dict] = []
    cur: dict | None = None
    for t in sorted(by_b.keys() | by_q.keys()):
        ra, rq = by_b.get(t), by_q.get(t)
        # Each price going in: the last close, else (its first bucket) its first trade.
        ao = a if a is not None else (ra["open_algo"] if ra else None)
        bo = b if b is not None else (rq["open_algo"] if rq else None)
        if ra:
            a = ra["close_algo"]
        if rq:
            b = rq["close_algo"]
        if t < start or not _pos(ao, bo, a, b):
            continue
        po, pc = ao / bo, a / b
        # Each one's range in the bucket, from its price going in.
        ah, al = (max(ra["high_algo"], ao), min(ra["low_algo"], ao)) if ra else (a, a)
        bh, bl = (max(rq["high_algo"], bo), min(rq["low_algo"], bo)) if rq else (b, b)
        if not _pos(al, bl):
            continue
        if ah == al:   # the base held (or is ALGO): the pair's extremes are the quote's
            h, lo = ah / bl, ah / bh
        else:          # exact if the quote held (bh == bl); else both together
            h, lo = ah / bh, al / bl
        h, lo = max(h, po, pc), min(lo, po, pc)
        v = (ra["vol_algo"] or 0.0) / b if ra else 0.0
        n = int(ra["swaps"]) if ra else 0
        k = t // secs * secs
        if cur is None or cur["t"] != k:
            cur = {"t": k, "o": po, "h": h, "l": lo, "c": pc, "v": v, "n": n}
            out.append(cur)
        else:
            cur["h"] = max(cur["h"], h)
            cur["l"] = min(cur["l"], lo)
            cur["c"] = pc
            cur["v"] += v
            cur["n"] += n
    return out


async def read_pair(store, asset: int, quote: int, secs: int, start: int, end: int) -> list[dict]:
    """The pair's candles from `start` up to `end`, whole buckets only (as
    Store.candles: a bucket counts from its start)."""
    fine = FINER[secs]
    first = -(-start // secs) * secs
    last = -(-end // secs) * secs
    base = await store.candle_rows(asset, fine, first, last)
    quote_rows = await store.candle_rows(quote, fine, first, last)
    return pair_candles(base, quote_rows, secs, first)
