"""Per-protocol swap decoders over a block walk."""

from adx.chain.block import walk
from adx.decode import pact, tinyman_v1, tinyman_v2
from adx.decode.swap import Swap


def swaps_in_block(block: dict, prev_counter: int | None = None) -> list[Swap]:
    """Every Tinyman V2 and V1.1 swap and every Pact pool SWAP call in the block, in
    execution order. Pact candidates still need their app checked against
    the pool registry (`adx.market.pools.PactApps`): any app may take a
    "SWAP" arg."""
    hdr = block.get("block", block)
    rnd, ts = hdr.get("rnd", 0), hdr.get("ts", 0)
    out = []
    for ref in walk(block, prev_counter):
        s = (tinyman_v2.decode(ref, rnd, ts) or tinyman_v1.decode(ref, rnd, ts)
             or pact.decode(ref, rnd, ts))
        if s is not None:
            out.append(s)
    return out
