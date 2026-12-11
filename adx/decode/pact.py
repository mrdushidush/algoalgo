"""Pact pool swaps (constant product and StableSwap).

Each Pact pool is its own app. A swap is a transfer into the pool's app
address followed, in the same group (or the same inner-txn list, when a
router makes it), by a call with args ("SWAP", min out) and foreign assets
[primary, secondary]. The pool pays out with an inner txn, and its global
delta holds the new reserves: "A" = primary, "B" = secondary.

Any app may take a "SWAP" arg and write "A"/"B", so a swap here is a
candidate until the pool registry has confirmed the app is a pool Pact made
(`adx.market.pools.PactApps`) and the call named that pool's assets.
"""

from algosdk.logic import get_application_address

from adx.chain.block import TxnRef, transfer
from adx.decode.common import context, delta_uint, first_arg
from adx.decode.swap import PROTOCOL_PACT, Swap

_APP_ADDRESS: dict[int, str] = {}


def app_address(app_id: int) -> str:
    a = _APP_ADDRESS.get(app_id)
    if a is None:
        a = _APP_ADDRESS[app_id] = get_application_address(app_id)
    return a


def decode(ref: TxnRef, rnd: int, ts: int) -> Swap | None:
    txn = ref.txn
    if txn.get("type") != "appl" or first_arg(txn) != b"SWAP":
        return None
    app_id = txn.get("apid")
    assets = txn.get("apas") or []
    gd = ref.dt.get("gd") or {}
    if not app_id or len(assets) != 2 or not gd:
        return None
    pool = app_address(app_id)

    # The deposit: the nearest transfer into the pool ahead of the call.
    deposit = None
    for i in range(ref.pos - 1, -1, -1):
        t = transfer(ref.sibling(i) or {})
        if t is not None and t[1] == pool and t[2] in assets:
            deposit = t
            break
    if deposit is None:
        return None
    asset_in, amount_in = deposit[2], deposit[3]

    # The payout: the pool's inner transfers of the other asset.
    asset_out = assets[1] if asset_in == assets[0] else assets[0]
    amount_out = 0
    for inner in ref.dt.get("itx") or []:
        t = transfer(inner.get("txn", {}))
        if t is not None and t[0] == pool and t[2] == asset_out:
            amount_out += t[3]
    if amount_out == 0 or amount_in == 0:
        return None

    reserves = {}
    a, b = delta_uint(gd, "A"), delta_uint(gd, "B")
    if a is not None:
        reserves[assets[0]] = a
    if b is not None:
        reserves[assets[1]] = b
    return Swap(
        round=rnd, timestamp=ts, protocol_id=PROTOCOL_PACT,
        pool=pool, app_id=app_id,
        asset_in=asset_in, amount_in=amount_in,
        asset_out=asset_out, amount_out=amount_out,
        reserves=reserves,
        order=(assets[0], assets[1]),
        **context(ref),
    )
