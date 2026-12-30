"""Pact's second-generation pools (adx.decode.pact_v2): which apps are
pools, and the reserves a swap leaves them with.

Both kinds are stored with the reserves of the 50/50 constant-product pool
with the same price and the same value, so prices, depth, TVL and the
database's replays treat every pool alike:

- Weighted: its own counters reserve_a / reserve_b, as they are when its
  weights are even (every pool Pact had deployed on 2026-12-16 was 50/50);
  otherwise the even pool with the same spot price, (b / w_b) / (a / w_a),
  and value.
- Concentrated liquidity: its price from the swap's own log, and the value
  of what its liquidity holds at that price. Holdings are worked out from
  the pool's tick boxes (each tick's liquidity over its price range, the
  usual concentrated-liquidity amounts), read once per pool and again
  every few hours (deposits and withdrawals aren't decoded), and moved by
  each swap in between. Its stored "reserves" are therefore not token
  counts: price and value are exact, the split between the two is even.

Prices are square roots in fixed point (scale 2^64 - 1), falling as the
tick rises; tick k (in units of the pool's tick spacing) sits at
1.0001^(-k * spacing / 2). One domain only covers prices <= 1: in the
normal one the square is a per b, in the flipped one (ticks and tick
boxes from 1,000,000 on) b per a. Pact's docs, "Concentrated Liquidity".
The amounts were checked against real deposits (PositionMinted: equal to
the base unit) and Pact's own TVL for its five busiest pools (within
0.5%, 2026-12-16).
"""

import asyncio
import logging
import math
import time
from dataclasses import dataclass

from algosdk.logic import get_application_address

from adx.decode.pact_v2 import FACTORY_APP
from adx.decode.swap import MAX_UNITS, PROTOCOL_PACT_CL, PROTOCOL_PACT_WEIGHTED, Swap

log = logging.getLogger(__name__)

# Every pool is created by the factory's app address (only its own code can).
CREATOR = get_application_address(FACTORY_APP)
SCALE = 2**64 - 1            # square-root prices' fixed point
FLIP = 1_000_000             # ticks and tick boxes from here are the flipped domain
LN_TICK = math.log(1.0001)
WEIGHT_ONE = 10_000          # weights are in basis points
TICKS_PER_BOX = 100          # UInt80[100]
# A concentrated pool's holdings are read again this long after the last
# read (on its next swap), and after a failed read this long.
HOLDINGS_TTL = 6 * 3600
RETRY_AFTER = 600


def sqrt_at(tick: int, spacing: int) -> float:
    """A tick's square-root price, in its own domain."""
    return math.exp(-tick * spacing * LN_TICK / 2)


def cl_price(price: int, tick: int) -> float:
    """Base units of b per base unit of a, from a square-root price and the
    tick it sits in (which says the domain). 0 if unknown."""
    s = price / SCALE
    if s <= 0:
        return 0.0
    return s * s if tick >= FLIP else 1 / (s * s)


def cl_holdings(spacing: int, tick: int, price: int,
                boxes: dict[int, bytes]) -> tuple[float, float]:
    """(a, b) in base units that a concentrated pool's liquidity holds at
    its current tick and square-root price. `boxes`: its tick-liquidity
    boxes, {group: UInt80[100]}, group = tick // 100 (+ 1,000,000 in the
    flipped domain).

    Each tick [t, t + 1) holds liquidity L between sqrt prices s_l (at
    t + 1) and s_u (at t). In the domain's own terms (x the asset priced,
    y the one it's priced in: a and b in the flipped domain, b and a in the
    normal one) a tick above the price holds x = L (1/s_l - 1/s_u), one
    below it y = L (s_u - s_l), and the current tick some of each. Every
    tick of the other domain lies on one side of the price: all y."""
    s_c = price / SCALE
    cur_flip = tick >= FLIP
    cur = tick - (FLIP if cur_flip else 0)
    a = b = 0.0
    for group, data in boxes.items():
        flip = group >= FLIP
        first = (group - (FLIP if flip else 0)) * TICKS_PER_BOX
        for k in range(min(TICKS_PER_BOX, len(data) // 10)):
            liq = int.from_bytes(data[10 * k:10 * k + 10], "big")
            if not liq:
                continue
            t = first + k
            s_u, s_l = sqrt_at(t, spacing), sqrt_at(t + 1, spacing)
            if flip != cur_flip or t > cur:
                x, y = 0.0, liq * (s_u - s_l)
            elif t < cur:
                x, y = liq * (1 / s_l - 1 / s_u), 0.0
            else:
                x = liq * max(0.0, 1 / s_c - 1 / s_u) if s_c > 0 else 0.0
                y = liq * max(0.0, s_c - s_l)
            if flip:
                a, b = a + x, b + y
            else:
                a, b = a + y, b + x
    return a, b


def even_reserves(value_b: float, price: float) -> tuple[int, int] | None:
    """The 50/50 constant-product reserves (a, b) with this price (b per a)
    and total value (in b); None if either is 0. (0, 0), a pool that prices
    nothing, if either is past MAX_UNITS: a price at the end of its range
    says nothing, and anyone can make a pool of two worthless tokens there."""
    if not value_b > 0 or not price > 0:
        return None
    a, b = value_b / 2 / price, value_b / 2
    if not (a <= MAX_UNITS and b <= MAX_UNITS):
        return 0, 0
    return round(a), round(b)


def weighted_reserves(ra: int, rb: int, weight_a: int) -> tuple[int, int]:
    """A weighted pool's reserves as an even pool's (see the module)."""
    if weight_a == WEIGHT_ONE // 2 or not 0 < weight_a < WEIGHT_ONE or ra <= 0 or rb <= 0:
        return ra, rb
    wa = weight_a / WEIGHT_ONE
    wb = 1 - wa
    even = even_reserves(rb / wb, (rb / wb) / (ra / wa))
    return even if even is not None else (ra, rb)


@dataclass
class V2Pool:
    app_id: int
    protocol_id: int
    a: int                    # Pact's asset a (the primary) and b
    b: int
    weight_a: int = WEIGHT_ONE // 2    # weighted: a's weight, basis points
    spacing: int = 0                   # concentrated: tick spacing
    # Concentrated: (a, b) its liquidity holds, as of the last read moved
    # by the swaps since. None until read.
    held: tuple[float, float] | None = None
    next_read: float = 0.0             # monotonic time the holdings are due again
    reading: bool = False


class PactV2Apps:
    """Which apps that made a Pact v2 swap are pools Pact's factory made,
    of what kind and pair (one read per app), and the reserves each swap
    leaves its pool with.

    The vault's booking already vouches for the pool (adx.decode.pact_v2);
    the read checks its creator too and gives what the reserves need. A
    failed read of a pool raises: the caller retries the block rather than
    drop a swap. A concentrated pool's holdings are best effort: read in
    the background (`background`), they leave its first swaps without
    reserves until they come, and a failed read only logs."""

    def __init__(self, algod, holdings_ttl: float = HOLDINGS_TTL, background: bool = True):
        self._algod = algod
        self._ttl = holdings_ttl
        self._background = background
        self._pools: dict[int, V2Pool | None] = {}
        self._tasks: set[asyncio.Task] = set()

    async def pool(self, app_id: int) -> V2Pool | None:
        if app_id in self._pools:
            return self._pools[app_id]
        app = await self._algod.application(app_id)
        gs = app["global"] if app else {}
        p = None
        if all(isinstance(gs.get(k), int) for k in ("asset_a", "asset_b", "weight_a")):
            p = V2Pool(app_id, PROTOCOL_PACT_WEIGHTED, gs["asset_a"], gs["asset_b"],
                       weight_a=gs["weight_a"])
        elif all(isinstance(gs.get(k), int) for k in ("a", "b", "tick_spacing", "current_price")):
            p = V2Pool(app_id, PROTOCOL_PACT_CL, gs["a"], gs["b"], spacing=gs["tick_spacing"])
        if p is not None and app["creator"] != CREATOR:
            log.warning("app %d has Pact v2's keys but Pact's factory didn't make it "
                        "(creator %s): its swaps are ignored", app_id, app["creator"])
            p = None
        self._pools[app_id] = p
        return p

    async def accept(self, s: Swap) -> bool:
        """Whether a decoded Pact v2 swap is its pool's: a pool of that kind
        holding that pair. If so, its reserves after the swap (Pact's asset
        order in `order`)."""
        p = await self.pool(s.app_id)
        if p is None or p.protocol_id != s.protocol_id or {p.a, p.b} != {s.asset_in, s.asset_out}:
            return False
        s.order = (p.a, p.b)
        if p.protocol_id == PROTOCOL_PACT_WEIGHTED:
            ra, rb = s.raw.get("reserve_a"), s.raw.get("reserve_b")
            if ra is not None and rb is not None:
                ra, rb = weighted_reserves(ra, rb, p.weight_a)
                s.reserves = {p.a: ra, p.b: rb}
            return True
        if p.held is not None:
            held = {p.a: p.held[0], p.b: p.held[1]}
            held[s.asset_in] += s.raw.get("net_in", s.amount_in)
            held[s.asset_out] -= s.amount_out + s.raw.get("out_fee", 0)
            if held[s.asset_out] < 0:
                # Paid out more than we think it holds: what we hold is
                # wrong (a deposit we didn't see, a read made after this
                # swap). No reserves from it; read it again.
                p.held, p.next_read = None, 0.0
            else:
                p.held = (held[p.a], held[p.b])
        if not p.reading and (p.held is None or time.monotonic() >= p.next_read):
            if self._background:
                task = asyncio.create_task(self.refresh(p))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
            else:
                await self.refresh(p)
        price = cl_price(s.raw.get("price", 0), s.raw.get("tick", 0))
        if p.held is not None:
            even = even_reserves(p.held[0] * price + p.held[1], price)
            if even is not None:
                s.reserves = {p.a: even[0], p.b: even[1]}
        return True

    async def refresh(self, p: V2Pool) -> None:
        """A concentrated pool's holdings, from its state and tick boxes."""
        p.reading = True
        try:
            app = await self._algod.application(p.app_id)
            gs = app["global"] if app else {}
            boxes = {}
            for name in await self._algod.box_names(p.app_id):
                if len(name) == 8:          # tick liquidity; "l"/"u" boxes are LP shares
                    data = await self._algod.box(p.app_id, name)
                    if data:
                        boxes[int.from_bytes(name, "big")] = data
            p.held = cl_holdings(p.spacing, int(gs["current_tick"]), int(gs["current_price"]),
                                 boxes)
            p.next_read = time.monotonic() + self._ttl
        except Exception as e:
            p.next_read = time.monotonic() + RETRY_AFTER
            log.warning("pact v2 pool %d: holdings not read (%s); again in %d s",
                        p.app_id, e, RETRY_AFTER)
        finally:
            p.reading = False

    async def settle(self) -> None:
        """Wait for the holdings reads under way (tests, shutdown)."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
