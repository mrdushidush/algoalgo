"""Pact's second-generation pools: weighted and concentrated liquidity.

Since 2026-08 Pact deploys pools from one factory (app 3656084442), and one
vault (app 3656084807) holds every such pool's coins: a trader sends the
input to the vault's address and calls the pool, the pool works out the
trade and calls the vault as an inner txn to book it and pay out. Each
pool logs its own event, and the vault logs one more naming the pool.

- Weighted pools: swap(txn,uint64)uint64, selector 035942b0, logs
  Swapped(trader, asset_in, amount_in, asset_out, amount_out), amount_out
  after any manager fee. Its global delta holds the new reserve_a /
  reserve_b (the pool's own counters of its share of the vault).
- Concentrated liquidity (from 2026-11-10): swap(txn,uint64)void, selector
  4336f62a, logs PoolSwapped(trader, asset_in, amount_in, asset_out,
  amount_out, protocol_fee, tick_start, tick_end, price_end, last_tick,
  last_liquidity). The pool keeps no reserves, only its price.

The vault's own Swapped(pool, asset_in, amount_in, asset_out, amount_out,
receiver) is what makes a swap count: the vault takes calls only from apps
its factory made (it reads the caller's creator), so a look-alike app with
the same selectors and logs never gets one. amount_in there is net of the
protocol's input fee; the pool's own event has the trader's gross amount.

The decoder leaves the reserves to the pipeline: a weighted pool's need
its weight and asset order, and a concentrated pool's come from its
holdings (adx.market.pact_v2), both read once per pool.

Specs: pact.fi/docs/references/arc-56-specs (ManagedWeightedPool,
ConcentratedLiquidity, Vault), read 2026-12-16.
"""

from adx.chain.block import TxnRef, as_bytes
from adx.decode.common import context, delta_uint, first_arg
from adx.decode.pact import app_address
from adx.decode.swap import PROTOCOL_PACT_CL, PROTOCOL_PACT_WEIGHTED, Swap

VAULT_APP = 3656084807
FACTORY_APP = 3656084442

WEIGHTED_SWAP = bytes.fromhex("035942b0")      # swap(txn,uint64)uint64
CL_SWAP = bytes.fromhex("4336f62a")            # swap(txn,uint64)void
VAULT_SWAP = bytes.fromhex("e7b7bb26")         # swap(uint64 x 6,address)void
WEIGHTED_SWAPPED = bytes.fromhex("adaa71c9")   # Swapped(address,uint64,uint64,uint64,uint64)
CL_SWAPPED = bytes.fromhex("cfe309f3")         # PoolSwapped(address,uint64 x 9,uint80)
VAULT_SWAPPED = bytes.fromhex("084c1e64")      # Swapped(uint64,uint64,uint64,uint64,uint64,address)

POOL_SWAPS = {WEIGHTED_SWAP: (PROTOCOL_PACT_WEIGHTED, WEIGHTED_SWAPPED, 68),
              CL_SWAP: (PROTOCOL_PACT_CL, CL_SWAPPED, 118)}


def _u64(b: bytes, at: int) -> int:
    return int.from_bytes(b[at:at + 8], "big")


def _log(dt: dict, selector: bytes, length: int) -> bytes | None:
    for raw in dt.get("lg") or []:
        b = as_bytes(raw)
        if b[:4] == selector and len(b) == length:
            return b
    return None


def _vault_booking(ref: TxnRef, app_id: int) -> tuple[bytes, list[bytes]] | None:
    """The vault's Swapped log for this pool, from the pool call's own
    inner txns, and that inner call's args."""
    for inner in ref.dt.get("itx") or []:
        txn = inner.get("txn") or {}
        if txn.get("type") != "appl" or txn.get("apid") != VAULT_APP:
            continue
        args = [as_bytes(a) for a in txn.get("apaa") or []]
        if not args or args[0] != VAULT_SWAP:
            continue
        b = _log(inner.get("dt") or {}, VAULT_SWAPPED, 76)
        if b is not None and _u64(b, 4) == app_id:
            return b, args
    return None


def decode(ref: TxnRef, rnd: int, ts: int) -> Swap | None:
    txn = ref.txn
    if txn.get("type") != "appl":
        return None
    sel = first_arg(txn)
    kind = None if sel is None else POOL_SWAPS.get(as_bytes(sel))
    app_id = txn.get("apid")
    if kind is None or not app_id:
        return None
    protocol_id, event, length = kind
    ev = _log(ref.dt, event, length)
    booking = _vault_booking(ref, app_id)
    if ev is None or booking is None:
        return None
    vault, vargs = booking
    asset_in, amount_in = _u64(ev, 36), _u64(ev, 44)
    asset_out, amount_out = _u64(ev, 52), _u64(ev, 60)
    # The vault booked the same trade: same assets, the same payout.
    if (_u64(vault, 12), _u64(vault, 28), _u64(vault, 36)) != (asset_in, asset_out, amount_out):
        return None
    if amount_in == 0 or amount_out == 0 or asset_in == asset_out:
        return None

    # What the pool's share of the vault gained and lost: the input net of
    # the protocol's fee, the payout plus any fee taken on it.
    raw = {"net_in": _u64(vault, 20),
           "out_fee": _u64(vargs[6], 0) if len(vargs) > 6 and len(vargs[6]) == 8 else 0}
    if protocol_id == PROTOCOL_PACT_WEIGHTED:
        gd = ref.dt.get("gd") or {}
        ra, rb = delta_uint(gd, "reserve_a"), delta_uint(gd, "reserve_b")
        if ra is not None:
            raw["reserve_a"] = ra
        if rb is not None:
            raw["reserve_b"] = rb
    else:
        raw["protocol_fee"] = _u64(ev, 68)
        raw["tick"] = _u64(ev, 84)
        raw["price"] = _u64(ev, 92)
        raw["liquidity"] = int.from_bytes(ev[108:118], "big")
    return Swap(
        round=rnd, timestamp=ts, protocol_id=protocol_id,
        pool=app_address(app_id), app_id=app_id,
        asset_in=asset_in, amount_in=amount_in,
        asset_out=asset_out, amount_out=amount_out,
        raw=raw,
        **context(ref),
    )
