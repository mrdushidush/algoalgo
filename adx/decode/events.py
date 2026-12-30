"""Chain events that aren't swaps, for the live page's quiet stretches.

On 2026-12-04 (600 blocks at midday), 59% of blocks held no swap and the
page sat still for up to ~56 s; transfers worth $1k+, xALGO mints and burns
and Tinyman liquidity moves together cut the quiet blocks by ~43%. This
module finds them; the market (adx.market.live) values them and keeps the
ones worth showing.

  - liquidation: a Folks Finance V2 liquidate call on a loan app, top-level
    or made by a contract (3QEMZC7K and others liquidate from their own
    apps), by whoever sent the top-level txn;
  - mint / burn: ALGO paid into Folks' xALGO consensus app (a mint), or
    xALGO sent back to it (a burn), at any depth;
  - transfer: a top-level ALGO or ASA payment, alone or in a group of plain
    payments: one grouped with an app call (a swap, liquidity, lending) or
    a mint/burn is a leg of it, not news;
  - donation: a top-level payment to one of our donation addresses
    (ADX_DONATION_ADDRESS), whatever it is grouped with.
"""

from dataclasses import dataclass, field

from algosdk.logic import get_application_address

from adx.chain.block import TxnRef, addr, as_bytes, b64, transfer, walk
from adx.decode import OddTxns
from adx.decode.common import first_arg

# Folks Finance V2 loan apps.
FOLKS_LOANS = {
    971388781: "General",
    971388977: "Stablecoin efficiency",
    971389489: "ALGO efficiency",
    1202382736: "Ultraswap up",
    1202382829: "Ultraswap down",
    3184333108: "Algorand ecosystem",
}
LIQUIDATE_SELECTOR = bytes.fromhex("4a5e7f23")

XALGO_APP_ID = 1134695678
XALGO_ASSET_ID = 1134696561
XALGO_APP_ADDRESS = get_application_address(XALGO_APP_ID)


@dataclass
class Event:
    kind: str                 # liquidation | mint | burn | transfer | donation
    round: int
    ts: int
    offset: int               # the chain's txn counter at its txn
    group: str                # b64 group id, "" for none
    actor: str                # who sent it (the top-level sender)
    asset: int = 0
    amount: int = 0           # base units
    to: str | None = None     # a transfer's receiver
    extra: dict = field(default_factory=dict)


def _group(ref: TxnRef) -> str:
    grp = ref.top.get("grp")
    return b64(grp) if grp is not None else ""


def events_in_block(block: dict, swap_groups=frozenset(),
                    prev_counter: int | None = None,
                    donation_to=frozenset()) -> list[Event]:
    """Liquidations, xALGO mints/burns, plain transfers and donations, in
    execution order. swap_groups: the b64 group ids of the block's swaps,
    whose transfers are swap legs. donation_to: addresses whose incoming
    top-level payments are donations."""
    hdr = block.get("block", block)
    rnd, ts = hdr.get("rnd", 0), hdr.get("ts", 0)
    special: list[Event] = []
    transfers: list[Event] = []
    busy = set(swap_groups)
    odd = OddTxns()

    def look(ref: TxnRef) -> None:
        txn = ref.txn
        kind = txn.get("type")
        if kind == "appl":
            if ref.depth == 0:
                # Payments grouped with an app call are its legs (swaps,
                # liquidity, lending), not news.
                busy.add(_group(ref))
            app = txn.get("apid")
            if app in FOLKS_LOANS and first_arg(txn) is not None and (
                as_bytes(first_arg(txn)) == LIQUIDATE_SELECTOR
            ):
                accounts = txn.get("apat") or []
                via = ref.top.get("apid") if ref.depth > 0 else None
                special.append(Event(
                    "liquidation", rnd, ts, ref.counter, _group(ref),
                    addr(ref.top["snd"]),
                    extra={
                        "loan": FOLKS_LOANS[app],
                        "escrow": addr(accounts[0]) if accounts else None,
                        "via": via,
                    },
                ))
                busy.add(_group(ref))
            return
        tr = transfer(txn)
        if tr is None:
            return
        snd, rcv, asset, amount = tr
        if rcv in donation_to and ref.depth == 0 and amount > 0 and snd != rcv:
            special.append(Event(
                "donation", rnd, ts, ref.counter, _group(ref), snd,
                asset=asset, amount=amount, to=rcv,
            ))
            return
        if rcv == XALGO_APP_ADDRESS and amount > 0:
            if asset == 0:
                ev = "mint"
            elif asset == XALGO_ASSET_ID:
                ev = "burn"
            else:
                return
            special.append(Event(
                ev, rnd, ts, ref.counter, _group(ref), addr(ref.top["snd"]),
                asset=asset, amount=amount,
            ))
            busy.add(_group(ref))
            return
        if ref.depth == 0 and amount > 0 and snd != rcv:
            transfers.append(Event(
                "transfer", rnd, ts, ref.counter, _group(ref), snd,
                asset=asset, amount=amount, to=rcv,
            ))

    for ref in walk(block, prev_counter):
        # Like swaps_in_block: an odd txn is left out, not its whole block.
        try:
            look(ref)
        except Exception as e:
            odd.add(ref, e)
    odd.report("event", rnd)
    out = special + [
        t for t in transfers if not t.group or t.group not in busy
    ]
    return sorted(out, key=lambda e: e.offset)
