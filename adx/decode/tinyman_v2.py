"""Tinyman V2 swaps.

A swap is a call to the validator app with args ("swap", "fixed-input" |
"fixed-output", min/exact out) and the pool address as its first account.
The call logs what it did, one log per field: b"<name> %i" + uint64 big
endian (input_asset_id, input_amount, swap_amount, change, output_asset_id,
output_amount, poolers_fee_amount, protocol_fee_amount, total_fee_amount),
so the amounts need no transfer matching. Its local-state delta on the pool
account (account index 1) holds both reserves after the swap.
"""

from adx.chain.block import TxnRef, addr, as_bytes
from adx.decode.common import context, delta_uint, first_arg
from adx.decode.swap import PROTOCOL_TINYMAN_V2, Swap

VALIDATOR_APP_ID = 1002541853


def parse_logs(logs) -> dict[str, int]:
    out = {}
    for raw in logs or []:
        b = as_bytes(raw)
        name, sep, value = b.partition(b" %i")
        if sep and len(value) == 8:
            out[name.decode("ascii", "replace")] = int.from_bytes(value, "big")
    return out


def decode(ref: TxnRef, rnd: int, ts: int) -> Swap | None:
    txn = ref.txn
    if txn.get("type") != "appl" or txn.get("apid") != VALIDATOR_APP_ID:
        return None
    if first_arg(txn) != b"swap":
        return None
    dt = ref.dt
    if dt.get("ld") is None and not dt.get("lg"):
        return None  # rejected calls don't make it into blocks; be safe
    logs = parse_logs(dt.get("lg"))
    try:
        asset_in = logs["input_asset_id"]
        asset_out = logs["output_asset_id"]
        amount_out = logs["output_amount"]
        amount_in = logs["input_amount"] - logs.get("change", 0)
    except KeyError:
        return None
    accounts = txn.get("apat") or []
    if not accounts:
        return None
    pool = addr(accounts[0])
    reserves = {}
    pool_delta = (dt.get("ld") or {}).get(1) or {}
    r1 = delta_uint(pool_delta, "asset_1_reserves")
    r2 = delta_uint(pool_delta, "asset_2_reserves")
    hi, lo = max(asset_in, asset_out), min(asset_in, asset_out)
    if r1 is not None:
        reserves[hi] = r1
    if r2 is not None:
        reserves[lo] = r2
    return Swap(
        round=rnd, timestamp=ts, protocol_id=PROTOCOL_TINYMAN_V2,
        pool=pool, app_id=VALIDATOR_APP_ID,
        asset_in=asset_in, amount_in=amount_in,
        asset_out=asset_out, amount_out=amount_out,
        reserves=reserves, fee=logs.get("total_fee_amount", 0),
        **context(ref),
    )
