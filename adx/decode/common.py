"""Helpers shared by the decoders."""

from adx.chain.block import TxnRef, addr, b64


def first_arg(txn: dict) -> bytes | None:
    args = txn.get("apaa") or []
    return args[0] if args else None


def context(ref: TxnRef) -> dict:
    """The Swap fields every decoder fills the same way: who traded, through
    what, and where in the chain."""
    top = ref.top
    grp = top.get("grp")
    snd = addr(ref.txn["snd"])
    trader = addr(top["snd"])
    via = None
    if ref.depth > 0 and top.get("type") == "appl":
        via = top.get("apid")
    return {
        "offset": ref.counter,
        "group": b64(grp) if grp is not None else "",
        "top_index": ref.top_index,
        "trader": trader,
        "executor": snd if snd != trader else None,
        "via_app": via,
    }


def delta_uint(delta: dict, key: str) -> int | None:
    """A uint set by a state delta ({key: {"at": 2, "ui": n}})."""
    v = delta.get(key)
    if not isinstance(v, dict) or v.get("at") != 2:
        return None
    return v.get("ui", 0)
