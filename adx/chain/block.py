"""A block as algod serves it (msgpack with apply data), and a walk over
every txn in it, inner txns included.

Byte fields (snd, rcv, apaa, apat, grp, lg) are msgpack bin and come back
as bytes; a few str fields aren't valid UTF-8 (state-delta keys and logs
can be), hence surrogateescape, and `as_bytes` to get them back.
"""

from base64 import b64encode
from dataclasses import dataclass
from functools import lru_cache
from typing import Iterator

import msgpack
from algosdk import encoding


def unpack_block(raw: bytes) -> dict:
    """The decoded /v2/blocks/{round}?format=msgpack response."""
    return msgpack.unpackb(
        raw, raw=False, strict_map_key=False, unicode_errors="surrogateescape"
    )


def as_bytes(v) -> bytes:
    if isinstance(v, bytes):
        return v
    if isinstance(v, str):
        return v.encode("utf-8", "surrogateescape")
    if v is None:
        return b""    # Go's msgpack writes an empty byte string as nil
    raise TypeError(f"not bytes: {type(v).__name__}")


def addr(v) -> str:
    """An address field (32 raw bytes) as its base32 form."""
    return _encode_address(as_bytes(v))


@lru_cache(maxsize=1 << 16)
def _encode_address(b: bytes) -> str:
    # Cached: each encode computes a SHA-512/256 checksum (~11 us), and a
    # block names the same pools, apps and traders over and over.
    return encoding.encode_address(b)


def b64(v) -> str:
    return b64encode(as_bytes(v)).decode()


@dataclass(frozen=True)
class TxnRef:
    """One txn of a block, top-level or inner, where it sits."""

    stxn: dict            # signed txn with apply data ("txn", "dt", ...)
    counter: int          # the chain's txn counter at this txn (Vestige's "offset")
    top_index: int        # payset position of its top-level txn
    top: dict             # that top-level txn's "txn"
    siblings: list        # the list it sits in: the payset or a parent's itx
    pos: int              # its index there
    depth: int            # 0 = top level

    @property
    def txn(self) -> dict:
        return self.stxn.get("txn", {})

    @property
    def dt(self) -> dict:
        return self.stxn.get("dt") or {}

    def sibling(self, i: int) -> dict | None:
        """Another txn of the same list (group or itx), by index."""
        if 0 <= i < len(self.siblings):
            return self.siblings[i].get("txn", {})
        return None


def walk(block: dict, prev_counter: int | None = None) -> Iterator[TxnRef]:
    """Every txn of the block in execution order (each txn, then its inner
    txns depth-first), numbered with the chain's txn counter.

    prev_counter: the previous block's "tc". Without it, the counter is
    worked back from this block's own "tc" and its txn count, which is the
    same number.

    A block rebuilt from the indexer (adx.chain.indexed) holds only some of
    the round's txns: each top-level one carries its counter ("_n") and a
    stand-in for its payset position ("_i"), and siblings are the txns the
    rebuilt payset holds.
    """
    hdr = block.get("block", block)
    payset = hdr.get("txns") or []
    if prev_counter is None:
        prev_counter = hdr.get("tc", 0) - sum(_count(st) for st in payset)
    n = prev_counter
    for i, st in enumerate(payset):
        top = st.get("txn", {})
        if "_n" in st:
            n = st["_n"] - 1
        top_index = st.get("_i", i)
        stack = [(st, payset, i, 0)]
        while stack:
            cur, sibs, pos, depth = stack.pop()
            n += 1
            yield TxnRef(cur, n, top_index, top, sibs, pos, depth)
            inner = (cur.get("dt") or {}).get("itx") or []
            for j in range(len(inner) - 1, -1, -1):
                stack.append((inner[j], inner, j, depth + 1))


def _count(st: dict) -> int:
    return 1 + sum(_count(i) for i in (st.get("dt") or {}).get("itx") or [])


def transfer(txn: dict) -> tuple[str, str, int, int] | None:
    """(sender, receiver, asset id, amount) of a pay or axfer; None for
    anything else (an opt-in is an axfer of 0 and is returned as such)."""
    t = txn.get("type")
    if t == "pay":
        return addr(txn["snd"]), addr(txn["rcv"]) if "rcv" in txn else "", 0, txn.get("amt", 0)
    if t == "axfer" and "arcv" in txn:
        snd = txn.get("asnd") or txn["snd"]  # clawback moves asnd's funds
        return addr(snd), addr(txn["arcv"]), txn.get("xaid", 0), txn.get("aamt", 0)
    return None
