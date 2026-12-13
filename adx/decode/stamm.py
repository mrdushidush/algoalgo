"""LiquiHog's STAMM pools: constant product, in several fee tiers.

Each pool is its own app and holds one pair, (aa, ab) with aa < ab, in up
to six tiers (fees 0.03% to 3%), each with its own reserves (globals
t<c>_ra / t<c>_rb) and LP token. xa / xb hold their sums, and a pool is
priced on those: arbitrage keeps the tiers within a fraction of a percent
of each other (12-13: the 60 deepest pools' sums were within 0.8% of their
deepest tier).

A swap is a transfer into the pool's app address followed, in the same
group (or the same inner-txn list, when a router makes it), by a call to
one of the swap methods with args (selector, aa, ab, ...). The pool pays
the swapper with inner transfers (a price-limited swap also hands back the
input it didn't use), and its global delta holds the new xa / xb. Both
contract generations (factories 3544766605 and 3797125682) swap this way;
only the second logs its swaps.

Any app may take those args and write xa / xb, so a swap here is a
candidate until the STAMM registry (`adx.market.pools.StammApps`) has
confirmed the app is a pool one of STAMM's factories made, holding the
pair the call named.
"""

from adx.chain.block import TxnRef, as_bytes, transfer
from adx.decode.common import context, delta_uint, first_arg
from adx.decode.pact import app_address
from adx.decode.swap import PROTOCOL_STAMM_V1, Swap

# The pool methods that swap (ARC-4 selectors, the same in both generations;
# swap_smart is gone from the second). Mints, burns and the admin methods
# move reserves too but aren't trades.
SWAP_METHODS = frozenset({
    bytes.fromhex("287d47b0"),   # swap: one tier
    bytes.fromhex("4c6ea2d7"),   # swap_limit: as far as a price, the rest handed back
    bytes.fromhex("92927b10"),   # swap_smart: up to three tiers, chosen by the pool
    bytes.fromhex("90c59a40"),   # swap_routed: (tier, amount) legs the caller gives
})


def _uint64(v) -> int | None:
    b = as_bytes(v)
    return int.from_bytes(b, "big") if len(b) == 8 else None


def decode(ref: TxnRef, rnd: int, ts: int) -> Swap | None:
    txn = ref.txn
    if txn.get("type") != "appl" or first_arg(txn) not in SWAP_METHODS:
        return None
    args = txn.get("apaa") or []
    app_id = txn.get("apid")
    gd = ref.dt.get("gd") or {}
    if not app_id or len(args) < 3 or not gd:
        return None
    aa, ab = _uint64(args[1]), _uint64(args[2])
    if aa is None or ab is None or not aa < ab:
        return None
    pool = app_address(app_id)

    # The deposit: the nearest transfer into the pool ahead of the call.
    deposit = None
    for i in range(ref.pos - 1, -1, -1):
        t = transfer(ref.sibling(i) or {})
        if t is not None and t[1] == pool and t[2] in (aa, ab):
            deposit = t
            break
    if deposit is None:
        return None
    swapper, asset_in = deposit[0], deposit[2]
    asset_out = ab if asset_in == aa else aa

    # The payout to the swapper, and any input handed back.
    amount_out = returned = 0
    for inner in ref.dt.get("itx") or []:
        t = transfer(inner.get("txn", {}))
        if t is None or t[0] != pool or t[1] != swapper:
            continue
        if t[2] == asset_out:
            amount_out += t[3]
        elif t[2] == asset_in:
            returned += t[3]
    amount_in = deposit[3] - returned
    if amount_out <= 0 or amount_in <= 0:
        return None

    reserves = {}
    xa, xb = delta_uint(gd, "xa"), delta_uint(gd, "xb")
    if xa is not None:
        reserves[aa] = xa
    if xb is not None:
        reserves[ab] = xb
    return Swap(
        round=rnd, timestamp=ts, protocol_id=PROTOCOL_STAMM_V1,
        pool=pool, app_id=app_id,
        asset_in=asset_in, amount_in=amount_in,
        asset_out=asset_out, amount_out=amount_out,
        reserves=reserves,
        order=(aa, ab),
        **context(ref),
    )
