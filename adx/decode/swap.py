"""The swap row every decoder emits.

It holds what Vestige's SwapSerializer needs (see `vestige_row`) plus what
the live page and the pool registry use: the raw amounts in base units, who
routed it, and the pool's reserves after it.
"""

from dataclasses import dataclass, field

# Vestige's protocol ids (GET /protocols), kept so rows and filters match.
PROTOCOL_TINYMAN_V1_1 = 1
PROTOCOL_TINYMAN_V2 = 2
PROTOCOL_PACT = 3
PROTOCOL_PACT_STABLE = 4
# LiquiHog's STAMM pools, one id per contract generation (each has its own
# factory). Vestige never listed them; its ids stop at 17.
PROTOCOL_STAMM_V1 = 18
PROTOCOL_STAMM_V2 = 19
STAMM_PROTOCOLS = frozenset({PROTOCOL_STAMM_V1, PROTOCOL_STAMM_V2})
# Pact's second generation (2026-08: one factory, one vault holding every
# pool's coins): weighted pools, and concentrated liquidity from 2026-11-10.
# Vestige never listed them either.
PROTOCOL_PACT_WEIGHTED = 20
PROTOCOL_PACT_CL = 21
PACT_V2_PROTOCOLS = frozenset({PROTOCOL_PACT_WEIGHTED, PROTOCOL_PACT_CL})

PROTOCOL_NAMES = {
    PROTOCOL_TINYMAN_V1_1: "Tinyman v1",
    PROTOCOL_TINYMAN_V2: "Tinyman",
    PROTOCOL_PACT: "Pact",
    PROTOCOL_PACT_STABLE: "Pact",
    PROTOCOL_STAMM_V1: "LiquiHog",
    PROTOCOL_STAMM_V2: "LiquiHog",
    PROTOCOL_PACT_WEIGHTED: "Pact",
    PROTOCOL_PACT_CL: "Pact",
}

# The most base units a swap or a pool may carry: what the database's
# numeric(20, 0) holds. A balance on the chain is a uint64 and always fits;
# reserves worked out from a price (adx.market.pact_v2) can be anything.
MAX_UNITS = 10**20 - 1


@dataclass
class Swap:
    round: int
    timestamp: int
    offset: int              # chain txn counter at the swap call
    group: str               # base64 group id of the top-level txn ("" if none)
    top_index: int           # payset position of the top-level txn
    protocol_id: int
    pool: str                # pool address (Tinyman) or app address (Pact)
    app_id: int              # the app called (Tinyman validator, or the Pact pool)
    trader: str              # sender of the top-level txn
    executor: str | None     # the swap call's sender when a contract made it
    via_app: int | None      # the top-level app that made the swap as an inner txn
    asset_in: int
    amount_in: int           # base units, net of any change returned
    asset_out: int
    amount_out: int
    # Pool reserves after the swap: {asset id: base units}.
    reserves: dict[int, int] = field(default_factory=dict)
    fee: int = 0             # base units of asset_in, where the protocol reports it
    # Pact: the call's two foreign assets, in its order (reserves[order[0]] is
    # the pool's "A"). The pipeline checks them against the pool's CONFIG.
    # STAMM: the pair the call named (aa, ab), checked against the pool's
    # globals. Pact v2: the pool's (a, b), set by its registry. Not stored.
    order: tuple[int, ...] = field(default=(), compare=False, repr=False)
    # Pact v2: what the pipeline needs to work out the pool's reserves
    # (adx.market.pact_v2.PactV2Apps.accept): the pool's own counters
    # (weighted) or its price and the vault's booking (concentrated). Not
    # stored.
    raw: dict = field(default_factory=dict, compare=False, repr=False)

    @property
    def pool_assets(self) -> tuple[int, int]:
        """(asset_1, asset_2) in Vestige's order: the higher id first."""
        a, b = sorted((self.asset_in, self.asset_out), reverse=True)
        return a, b


def vestige_row(s: Swap, decimals: dict[int, int],
                value_in_algo: dict[int, float] | None = None) -> dict:
    """The swap as Vestige's /swaps returned it: deltas from the POOL's side
    (what it took in is positive) in pool order, in whole units; values are
    absolute, in ALGO, where known. `address` is the trader."""
    a1, a2 = s.pool_assets

    def delta(asset: int) -> float:
        d = decimals.get(asset, 0)
        if asset == s.asset_out:
            return -s.amount_out / 10**d
        return s.amount_in / 10**d

    def value(asset: int) -> float | None:
        if value_in_algo is None or asset not in value_in_algo:
            return None
        return abs(delta(asset)) * value_in_algo[asset]

    row = {
        "type": 0,
        "network_id": 0,
        "protocol_id": s.protocol_id,
        "asset_1_id": a1,
        "asset_2_id": a2,
        "offset": s.offset,
        "block": s.round,
        "timestamp": s.timestamp,
        "group": s.group,
        "address": s.trader,
        "asset_1_delta": delta(a1),
        "asset_2_delta": delta(a2),
        "asset_1_delta_value": value(a1),
        "asset_2_delta_value": value(a2),
    }
    if s.executor:
        row["executor"] = s.executor
    return row
