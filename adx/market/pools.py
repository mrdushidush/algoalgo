"""Pools seen trading, their reserves as of their last swap, and which apps
are Pact pools.

Reserves come from the swaps' own state deltas, so keeping every pool
current costs no reads. A pool that hasn't traded since we started is
unknown until it does (or until `seed` reads it).
"""

import logging
from dataclasses import dataclass

from algosdk.logic import get_application_address

from adx.decode.swap import PROTOCOL_PACT_STABLE, PROTOCOL_STAMM_V1, PROTOCOL_STAMM_V2, Swap
from adx.market.pact_legacy import LEGACY_POOLS

log = logging.getLogger(__name__)


@dataclass
class Pool:
    address: str
    protocol_id: int
    app_id: int
    asset_a: int             # higher id (Vestige's asset_1)
    asset_b: int
    reserve_a: int = 0
    reserve_b: int = 0
    round: int = 0
    ts: int = 0              # block time of `round`, when known
    # Block time of the pool's last swap we know of (0: none). Unlike
    # `round`, a read of the pool's own reserves doesn't move it: it says
    # whether anyone trades the pool, so whether its price is kept in line.
    swap_ts: int = 0

    @property
    def constant_product(self) -> bool:
        return self.protocol_id != PROTOCOL_PACT_STABLE

    def reserve(self, asset: int) -> int:
        return self.reserve_a if asset == self.asset_a else self.reserve_b

    def other(self, asset: int) -> int:
        return self.asset_b if asset == self.asset_a else self.asset_a


class PoolBook:
    def __init__(self):
        self.pools: dict[str, Pool] = {}
        self.by_asset: dict[int, set[str]] = {}

    def update(self, s: Swap) -> Pool:
        a, b = s.pool_assets
        p = self.pools.get(s.pool)
        if p is None:
            p = self.pools[s.pool] = Pool(s.pool, s.protocol_id, s.app_id, a, b)
            self.by_asset.setdefault(a, set()).add(s.pool)
            self.by_asset.setdefault(b, set()).add(s.pool)
        p.protocol_id = s.protocol_id
        if a in s.reserves:
            p.reserve_a = s.reserves[a]
        if b in s.reserves:
            p.reserve_b = s.reserves[b]
        p.round = s.round
        p.ts = p.swap_ts = s.timestamp
        return p

    def add(self, p: Pool) -> None:
        """A pool loaded from storage, as it is."""
        self.pools[p.address] = p
        self.by_asset.setdefault(p.asset_a, set()).add(p.address)
        self.by_asset.setdefault(p.asset_b, set()).add(p.address)

    def seed(self, address: str, protocol_id: int, app_id: int,
             reserves: dict[int, int], rnd: int = 0) -> None:
        (a, ra), (b, rb) = sorted(reserves.items(), reverse=True)
        p = self.pools.get(address)
        if p is None:
            p = self.pools[address] = Pool(address, protocol_id, app_id, a, b)
            self.by_asset.setdefault(a, set()).add(address)
            self.by_asset.setdefault(b, set()).add(address)
        if p.round <= rnd:
            p.reserve_a, p.reserve_b, p.round = ra, rb, rnd

    def of(self, asset: int):
        for addr in self.by_asset.get(asset, ()):
            yield self.pools[addr]

    def lockup(self, asset: int) -> int:
        """Base units of the asset in every pool we know."""
        return sum(p.reserve(asset) for p in self.of(asset))


# Pact's pool factories (constant product, NFT). Every Pact pool made since
# the first of them was created by a factory's app address, which only the
# factory's own code can do.
PACT_FACTORIES = (1072843805, 1076423760)
FIRST_FACTORY_APP = min(PACT_FACTORIES)
# Pact's deployer accounts, which make the StableSwap pools themselves.
PACT_DEPLOYERS = frozenset({
    "PACTFIIFTBWHD52WFMKTSCDZWFVWZK4ZDSWIZHMROZLYD5PZFA4TLCWP7I",
    "PACTC5CQVKK6F43TPYII2WED72BXYIQ5OF7DKQREDOY4UXCYJRMGGQ5IQQ",
})
PACT_CREATORS = frozenset(get_application_address(a) for a in PACT_FACTORIES) | PACT_DEPLOYERS


def pact_made(app_id: int, creator: str) -> bool:
    """Pact made this app: since the factory, by its creator; before it,
    by the list of old pools (app ids only grow, so that list is final)."""
    if app_id < FIRST_FACTORY_APP:
        return app_id in LEGACY_POOLS
    return creator in PACT_CREATORS


class PactApps:
    """Which apps that took a "SWAP" call are Pact pools, of what kind, and
    their two assets in Pact's order (primary, secondary): one read per app.

    Pact's global keys prove nothing: any app can set them and claim any
    reserves in its own global state (a look-alike moved ALGO/USD 0.12 → 99
    in a test). So a pool must also be one Pact made (`pact_made`).

    A failed read raises: the caller retries the block rather than drop a
    swap it can't classify."""

    CP, STABLE, NOT_PACT = "cp", "stable", None

    def __init__(self, algod):
        self._algod = algod
        self._kind: dict[int, str | None] = {}
        self._assets: dict[int, tuple[int, int]] = {}

    async def kind(self, app_id: int) -> str | None:
        if app_id in self._kind:
            return self._kind[app_id]
        app = await self._algod.application(app_id)
        kind = self.NOT_PACT
        gs = app["global"] if app else {}
        cfg = gs.get("CONFIG")
        if ("A" in gs and "B" in gs and "LTID" in gs
                and isinstance(cfg, bytes) and len(cfg) >= 16):
            if pact_made(app_id, app["creator"]):
                kind = self.STABLE if "INITIAL_A" in gs else self.CP
                self._assets[app_id] = (int.from_bytes(cfg[0:8], "big"),
                                        int.from_bytes(cfg[8:16], "big"))
            else:
                log.warning("app %d has Pact's keys but Pact didn't make it (creator %s): "
                            "its swaps are ignored", app_id, app["creator"])
        self._kind[app_id] = kind
        return kind

    def assets(self, app_id: int) -> tuple[int, int] | None:
        """(primary, secondary) of a pool `kind` confirmed."""
        return self._assets.get(app_id)


# STAMM's pool factories, one per contract generation. Every STAMM pool is
# created by its factory's app address, which only the factory's own code
# can do.
STAMM_FACTORIES = {3544766605: PROTOCOL_STAMM_V1, 3797125682: PROTOCOL_STAMM_V2}
STAMM_CREATORS = {get_application_address(a): p for a, p in STAMM_FACTORIES.items()}


class StammApps:
    """Which apps that took a STAMM swap call are STAMM pools, of which
    generation (its protocol id), and their pair (aa, ab): one read per app.

    As with Pact, the keys prove nothing (any app can write xa / xb), so a
    pool must also be one a STAMM factory made.

    A failed read raises: the caller retries the block rather than drop a
    swap it can't classify."""

    def __init__(self, algod):
        self._algod = algod
        self._kind: dict[int, int | None] = {}
        self._assets: dict[int, tuple[int, int]] = {}

    async def kind(self, app_id: int) -> int | None:
        """The pool's protocol id, or None for any other app."""
        if app_id in self._kind:
            return self._kind[app_id]
        app = await self._algod.application(app_id)
        kind = None
        gs = app["global"] if app else {}
        aa, ab = gs.get("aa"), gs.get("ab")
        if (isinstance(aa, int) and isinstance(ab, int) and aa < ab
                and "xa" in gs and "xb" in gs):
            kind = STAMM_CREATORS.get(app["creator"])
            if kind is not None:
                self._assets[app_id] = (aa, ab)
            else:
                log.warning("app %d has STAMM's keys but no STAMM factory made it (creator %s): "
                            "its swaps are ignored", app_id, app["creator"])
        self._kind[app_id] = kind
        return kind

    def assets(self, app_id: int) -> tuple[int, int] | None:
        """(aa, ab) of a pool `kind` confirmed."""
        return self._assets.get(app_id)
