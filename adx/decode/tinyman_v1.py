"""Tinyman V1.1 swaps.

V1.1 pools are logicsig accounts, so a swap is a group the trader builds
with everything at the top level, around the validator app call:

  [i-1] the fee, trader -> pool
  [i]   the app call (552635992), sent BY THE POOL, args ("swap", "fi" |
        "fo"), the trader as its first account
  [i+1] the input, trader -> pool
  [i+2] the output, pool -> trader

The call logs nothing; the pool's local-state delta (account 0, the
sender) holds both reserves after the swap: s1 for asset_1 (the higher
id), s2 for asset_2.

The transfers the trader writes aren't always what the swap did: V1.1
credits any difference to the trader as "excess", redeemed later and
recorded only as a running total in their local state. A fixed-input
swap pays out the minimum the trader asked for and credits the rest of
the output; a fixed-output swap keeps the input it didn't need. So the
side the trader didn't fix is worked back from the reserves after the
swap (0.3% fee, all of it staying in the reserves):

  fixed input x:   out = r_out' * 0.997x / (r_in' - x)
  fixed output o:  x   = r_in' * o / (0.997 r_out' + o)

On 70 min of mainnet (12-04) both equal the pool's reserve change exactly
on every swap whose earlier reserves were known, and the swaps match
Vestige's protocol-1 rows one for one (offsets, assets, traders).
Drained pools (a reserve of 1) make the fixed-output formula blow up,
hence the clamps to the transfers.

Drained pools are real: on 12-04/05 one account (FPR75P3H...) emptied
the ALGO side of 50 V1.1 pools (~547k ALGO) with fixed-output swaps. The
validator keeps only the low 64 bits of the input it computes, so taking
all but 1 unit of a side costs that number mod 2^64: FPOU46NB, round
67573660, 204.41 USDC for 466,470 ALGO (needed 1.9e22, low 64 bits
204,413,470; it paid 1 more). Those rows are what the chain did. So are
the next swaps on such a pool, at its absurd price (100 ALGO for 40,459
USDC, mostly credited as excess). There the fixed-input formula is off by
up to 0.997x / r_in_before units (that one by 19 USDC of 40,459).
"""

from adx.chain.block import TxnRef, addr, as_bytes, b64, transfer
from adx.decode.common import delta_uint, first_arg
from adx.decode.swap import PROTOCOL_TINYMAN_V1_1, Swap

VALIDATOR_APP_ID = 552635992


def fixed_input_out(r_in_after: int, r_out_after: int, amount_in: int) -> int | None:
    """What a fixed-input swap took out of the pool, from the reserves after it."""
    r_in_before = r_in_after - amount_in
    if r_in_before <= 0:
        return None
    return r_out_after * 997 * amount_in // (1000 * r_in_before)


def fixed_output_in(r_in_after: int, r_out_after: int, amount_out: int) -> int:
    """The input a fixed-output swap used, from the reserves after it."""
    return -(-r_in_after * amount_out * 1000 // (997 * r_out_after + 1000 * amount_out))


def decode(ref: TxnRef, rnd: int, ts: int) -> Swap | None:
    txn = ref.txn
    if txn.get("type") != "appl" or txn.get("apid") != VALIDATOR_APP_ID:
        return None
    if first_arg(txn) != b"swap":
        return None
    args = txn.get("apaa") or []
    mode = as_bytes(args[1]) if len(args) > 1 else b""
    pool = addr(txn["snd"])
    sent = ref.sibling(ref.pos + 1)
    got = ref.sibling(ref.pos + 2)
    t_in = transfer(sent) if sent else None
    t_out = transfer(got) if got else None
    if t_in is None or t_out is None or t_in[1] != pool or t_out[0] != pool:
        return None
    trader, _, asset_in, amount_in = t_in
    _, _, asset_out, amount_out = t_out
    if asset_in == asset_out:
        return None

    reserves = {}
    pool_delta = (ref.dt.get("ld") or {}).get(0) or {}
    s1 = delta_uint(pool_delta, "s1")
    s2 = delta_uint(pool_delta, "s2")
    hi, lo = max(asset_in, asset_out), min(asset_in, asset_out)
    if s1 is not None:
        reserves[hi] = s1
    if s2 is not None:
        reserves[lo] = s2
    r_in, r_out = reserves.get(asset_in), reserves.get(asset_out)
    if r_in and r_out:
        if mode == b"fi":
            out = fixed_input_out(r_in, r_out, amount_in)
            if out is not None:
                amount_out = max(amount_out, out)
        elif mode == b"fo":
            amount_in = min(amount_in, fixed_output_in(r_in, r_out, amount_out))

    grp = txn.get("grp")
    return Swap(
        round=rnd, timestamp=ts, protocol_id=PROTOCOL_TINYMAN_V1_1,
        pool=pool, app_id=VALIDATOR_APP_ID,
        asset_in=asset_in, amount_in=amount_in,
        asset_out=asset_out, amount_out=amount_out,
        reserves=reserves, fee=amount_in * 3 // 1000,
        offset=ref.counter,
        group=b64(grp) if grp is not None else "",
        top_index=ref.top_index,
        trader=trader,
        executor=None,
        via_app=None,
    )
