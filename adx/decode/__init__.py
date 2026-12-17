"""Per-protocol swap decoders over a block walk."""

from adx.chain.block import walk
from adx.decode import pact, pact_v2, stamm, tinyman_v1, tinyman_v2
from adx.decode.swap import Swap


def swaps_in_block(block: dict, prev_counter: int | None = None) -> list[Swap]:
    """Every Tinyman V2 and V1.1 swap, every Pact pool SWAP call, every
    swap of Pact's second-generation pools and every STAMM swap call in the
    block, in execution order. Pact and STAMM candidates still need their
    app checked against the pool registries (`adx.market.pools.PactApps`,
    `StammApps`): any app may take their args. Pact v2 swaps are the
    vault's own bookings, but need their pool read for its reserves
    (`adx.market.pact_v2.PactV2Apps`)."""
    hdr = block.get("block", block)
    rnd, ts = hdr.get("rnd", 0), hdr.get("ts", 0)
    out = []
    for ref in walk(block, prev_counter):
        s = (tinyman_v2.decode(ref, rnd, ts) or tinyman_v1.decode(ref, rnd, ts)
             or pact.decode(ref, rnd, ts) or pact_v2.decode(ref, rnd, ts)
             or stamm.decode(ref, rnd, ts))
        if s is not None:
            out.append(s)
    return out
