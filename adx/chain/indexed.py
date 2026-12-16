"""Blocks rebuilt from the indexer's answers, in the shape algod's msgpack
blocks have, so the same decoders read them (adx.history).

A rebuilt block holds only the txns a few searches returned: every call to
the Tinyman V2 validator, and every txn that touches one of the other
venues' pool addresses (a swap's deposit into a Pact pool is a txn of its
own, ahead of the call). The indexer returns a match's whole top-level txn,
inner txns included, so a router's swap comes with the legs around it.

What changes on the way:
- The indexer names fields in full, gives addresses in base32 and bytes in
  base64; a block uses msgpack's short keys and raw bytes.
- A block keys a call's local-state deltas by account index (0 = the
  sender, then the call's accounts, then any shared account it lists as
  "sa"); the indexer gives the address.
- A rebuilt payset holds only some of the block's txns, so each top-level
  txn carries its place in the chain (adx.chain.block.walk reads them):
  "_n", the chain's txn counter at it (the round before's counter plus its
  intra-round offset plus one, the same number walk counts in a whole
  block), and "_i", a stand-in for its payset position: the intra-round
  offset, which counts inner txns too.
"""

from base64 import b64decode
from functools import lru_cache

from algosdk import encoding

# The indexer's on-completion names, as a block's "apan".
_ON_COMPLETION = {"noop": 0, "optin": 1, "closeout": 2, "clear": 3, "update": 4, "delete": 5}


@lru_cache(maxsize=1 << 16)
def _raw(address: str) -> bytes:
    """Cached: each decode checks a SHA-512/256 checksum, and the same pool,
    app and trader addresses come back in nearly every rebuilt round."""
    return encoding.decode_address(address)


def _key(b64key: str) -> str:
    """A state key as a block's msgpack decodes it (str, surrogateescape)."""
    return b64decode(b64key).decode("utf-8", "surrogateescape")


def _value(v: dict) -> dict:
    """{"action", "bytes", "uint"} as a block's {"at", "bs", "ui"}."""
    out = {"at": v.get("action", 0)}
    if v.get("bytes"):
        out["bs"] = b64decode(v["bytes"]).decode("utf-8", "surrogateescape")
    if v.get("uint"):
        out["ui"] = v["uint"]
    return out


def _delta(entries: list[dict]) -> dict:
    return {_key(e["key"]): _value(e["value"]) for e in entries or []}


def to_stxn(t: dict) -> dict:
    """One indexer txn (with its inner txns) as a block's signed txn with
    apply data: {"txn": {...}, "dt": {...}}."""
    typ = t.get("tx-type", "")
    txn: dict = {"type": typ, "snd": _raw(t["sender"])}
    if t.get("group"):
        txn["grp"] = b64decode(t["group"])
    st: dict = {"txn": txn}
    if typ == "pay":
        p = t.get("payment-transaction") or {}
        if p.get("amount"):
            txn["amt"] = p["amount"]
        if p.get("receiver"):
            txn["rcv"] = _raw(p["receiver"])
        if p.get("close-remainder-to"):
            txn["close"] = _raw(p["close-remainder-to"])
        if p.get("close-amount"):
            st["ca"] = p["close-amount"]
    elif typ == "axfer":
        a = t.get("asset-transfer-transaction") or {}
        txn["xaid"] = a.get("asset-id", 0)
        if a.get("amount"):
            txn["aamt"] = a["amount"]
        if a.get("receiver"):
            txn["arcv"] = _raw(a["receiver"])
        if a.get("sender"):
            txn["asnd"] = _raw(a["sender"])
        if a.get("close-to"):
            txn["aclose"] = _raw(a["close-to"])
        if a.get("close-amount"):
            st["aca"] = a["close-amount"]
    elif typ == "appl":
        a = t.get("application-transaction") or {}
        if a.get("application-id"):
            txn["apid"] = a["application-id"]
        oc = _ON_COMPLETION.get(a.get("on-completion", "noop"), 0)
        if oc:
            txn["apan"] = oc
        if a.get("application-args"):
            txn["apaa"] = [b64decode(x) for x in a["application-args"]]
        if a.get("accounts"):
            txn["apat"] = [_raw(x) for x in a["accounts"]]
        if a.get("foreign-assets"):
            txn["apas"] = list(a["foreign-assets"])
        if a.get("foreign-apps"):
            txn["apfa"] = list(a["foreign-apps"])
        if t.get("created-application-index"):
            st["apid"] = t["created-application-index"]
    if t.get("created-asset-index"):
        st["caid"] = t["created-asset-index"]

    dt: dict = {}
    if t.get("logs"):
        dt["lg"] = [b64decode(x).decode("utf-8", "surrogateescape") for x in t["logs"]]
    if t.get("global-state-delta"):
        dt["gd"] = _delta(t["global-state-delta"])
    if t.get("local-state-delta"):
        # Account index as the block numbers it: the sender, the call's
        # accounts, then any other (shared) account, listed in "sa".
        accounts = [t["sender"]] + list((t.get("application-transaction") or {})
                                        .get("accounts") or [])
        shared: list[str] = []
        ld = {}
        for e in t["local-state-delta"]:
            addr = e["address"]
            if addr in accounts:
                i = accounts.index(addr)
            else:
                if addr not in shared:
                    shared.append(addr)
                i = len(accounts) + shared.index(addr)
            ld[i] = _delta(e.get("delta"))
        dt["ld"] = ld
        if shared:
            dt["sa"] = [_raw(a) for a in shared]
    if t.get("inner-txns"):
        dt["itx"] = [to_stxn(i) for i in t["inner-txns"]]
    if dt:
        st["dt"] = dt
    return st


def rebuild(rnd: int, ts: int, tc: int, prev_tc: int, roots: list[dict]) -> dict:
    """Round `rnd` as a block holding only `roots` (top-level indexer txns of
    that round, each once): {"block": {"rnd", "ts", "tc", "txns"}}, the
    payset in the chain's order. `tc` / `prev_tc`: the chain's txn counter
    after this round and after the one before (block headers)."""
    payset = []
    for t in sorted(roots, key=lambda t: t["intra-round-offset"]):
        st = to_stxn(t)
        intra = t["intra-round-offset"]
        st["_n"] = prev_tc + intra + 1
        st["_i"] = intra
        payset.append(st)
    return {"block": {"rnd": rnd, "ts": ts, "tc": tc, "txns": payset}}
