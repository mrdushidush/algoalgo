"""Per-protocol swap decoders over a block walk."""

import logging

from adx.chain.block import TxnRef, walk
from adx.decode import pact, pact_v2, stamm, tinyman_v1, tinyman_v2
from adx.decode.swap import Swap

log = logging.getLogger(__name__)


def swaps_in_block(block: dict, prev_counter: int | None = None) -> list[Swap]:
    """Every Tinyman V2 and V1.1 swap, every Pact pool SWAP call, every
    swap of Pact's second-generation pools and every STAMM swap call in the
    block, in execution order. Pact and STAMM candidates still need their
    app checked against the pool registries (`adx.market.pools.PactApps`,
    `StammApps`): any app may take their args. Pact v2 swaps are the
    vault's own bookings, but need their pool read for its reserves
    (`adx.market.pact_v2.PactV2Apps`).

    Anyone can call any app with anything, so a txn a decoder trips over is
    left out (and logged) rather than taking its whole block with it."""
    hdr = block.get("block", block)
    rnd, ts = hdr.get("rnd", 0), hdr.get("ts", 0)
    out = []
    odd = OddTxns()
    for ref in walk(block, prev_counter):
        try:
            s = (tinyman_v2.decode(ref, rnd, ts) or tinyman_v1.decode(ref, rnd, ts)
                 or pact.decode(ref, rnd, ts) or pact_v2.decode(ref, rnd, ts)
                 or stamm.decode(ref, rnd, ts))
        except Exception as e:
            odd.add(ref, e)
            continue
        if s is not None:
            out.append(s)
    odd.report("swap", rnd)
    return out


class OddTxns:
    """The txns of a block a decoder tripped over: one log line a block,
    however many there are (a stranger can send thousands)."""

    def __init__(self):
        self.count = 0
        self._first: tuple[int, Exception] | None = None

    def add(self, ref: TxnRef, e: Exception) -> None:
        self.count += 1
        if self._first is None:
            self._first = (ref.counter, e)

    def report(self, what: str, rnd: int) -> None:
        if self._first is not None:
            log.warning("round %d: %d txn(s) left out, their %s couldn't be read; the first is "
                        "txn %d: %r", rnd, self.count, what, *self._first)
