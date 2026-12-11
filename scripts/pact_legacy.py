"""Write adx/market/pact_legacy.py: the Pact pools made before Pact's pool
factory, which a swap's app must be one of when its id is below the factory's.

Since the factory (app 1072843805), every Pact pool is made by a factory or by
Pact's deployers, and `PactApps` checks the creator. Before it, anyone could
deploy a pool from Pact's UI, so the creator proves nothing and each pool's
program is different (Pact compiled the asset ids into it). App ids only
grow, so the set of apps below the factory's id is closed: this list is final.

Candidates come from Pact's API and Vestige's pool list (Vestige has nearly
all the old pools; Pact's API ~2%; Vestige closes 2026-12-31), plus any ids
given with --extra. Each is kept only if algod shows Pact's global keys and
its app account holds at least the reserves its global state claims.

    venv\\Scripts\\python scripts/pact_legacy.py [--extra ids.txt]

One read of each list, then two algod reads per old pool (~1,100 requests on
Nodely's free tier: run it from a machine whose quota nothing else needs).
"""

import argparse
import asyncio
import base64
from pathlib import Path

import httpx
from algosdk.logic import get_application_address

FIRST_FACTORY_APP = 1072843805
ALGOD = "https://mainnet-api.4160.nodely.dev"
OUT = Path(__file__).resolve().parent.parent / "adx" / "market" / "pact_legacy.py"


def pact_api_ids(c: httpx.Client) -> set[int]:
    ids, off = set(), 0
    while True:
        r = c.get("https://api.pact.fi/api/pools", params={"limit": 100, "offset": off})
        r.raise_for_status()
        d = r.json()
        ids |= {int(p["on_chain_id"]) for p in d["results"]}
        off += len(d["results"])
        if not d["results"] or off >= d["count"]:
            return ids


def vestige_ids(c: httpx.Client) -> set[int]:
    ids = set()
    for proto in (3, 4):  # Pact, Pact StableSwap
        off = 0
        while True:
            r = c.get("https://api.vestigelabs.org/pools",
                      params={"network_id": 0, "protocol_id": proto, "limit": 250, "offset": off})
            if r.status_code != 200:
                print(f"Vestige protocol {proto}: HTTP {r.status_code}, skipped")
                break
            rows = r.json().get("results", [])
            ids |= {int(p["application_id"]) for p in rows}
            if len(rows) < 250:
                break
            off += 250
    return ids


async def genuine(c: httpx.AsyncClient, app_id: int) -> bool:
    async def get(path: str):
        for i in range(5):
            try:
                r = await c.get(path)
            except httpx.TransportError:
                await asyncio.sleep(1 + i)
                continue
            if r.status_code == 404:
                return None
            if r.status_code in (429, 500, 502, 503, 504):
                await asyncio.sleep(1 + i)
                continue
            r.raise_for_status()
            return r.json()
        raise RuntimeError(f"{path}: no answer")

    app = await get(f"/v2/applications/{app_id}")
    if app is None:
        return False
    gs = {}
    for e in app["params"].get("global-state") or []:
        v = e["value"]
        gs[base64.b64decode(e["key"]).decode("utf-8", "replace")] = (
            v.get("uint", 0) if v["type"] == 2 else base64.b64decode(v.get("bytes", "")))
    if not all(k in gs for k in ("CONFIG", "A", "B", "LTID")) or len(gs["CONFIG"]) < 16:
        return False
    primary = int.from_bytes(gs["CONFIG"][0:8], "big")
    secondary = int.from_bytes(gs["CONFIG"][8:16], "big")
    acct = await get(f"/v2/accounts/{get_application_address(app_id)}")
    if acct is None:
        return False
    held = {0: acct["amount"] - acct.get("min-balance", 0)}
    held |= {h["asset-id"]: h["amount"] for h in acct.get("assets") or []}
    return held.get(primary, -1) >= gs["A"] and held.get(secondary, -1) >= gs["B"]


async def check(ids: list[int]) -> list[int]:
    sem = asyncio.Semaphore(8)
    async with httpx.AsyncClient(base_url=ALGOD, timeout=30) as c:
        async def one(app_id: int) -> int | None:
            async with sem:
                return app_id if await genuine(c, app_id) else None
        return sorted(a for a in await asyncio.gather(*(one(a) for a in ids)) if a)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--extra", type=Path, help="a file of more app ids, one per line")
    args = ap.parse_args()
    with httpx.Client(timeout=90) as c:
        p, v = pact_api_ids(c), vestige_ids(c)
    extra = set()
    if args.extra:
        extra = {int(x) for x in args.extra.read_text().split() if x.strip()}
    cands = sorted(a for a in p | v | extra if a < FIRST_FACTORY_APP)
    print(f"Pact API {len(p)}, Vestige {len(v)}, extra {len(extra)}: "
          f"{len(cands)} apps below the factory")
    kept = asyncio.run(check(cands))
    print(f"kept {len(kept)}; dropped {sorted(set(cands) - set(kept))}")
    rows = "\n".join("    " + ", ".join(str(a) for a in kept[i:i + 8]) + ","
                     for i in range(0, len(kept), 8))
    OUT.write_text(
        '"""Pact pools made before Pact\'s pool factory (app ids below 1072843805).\n\n'
        "Generated by scripts/pact_legacy.py: apps with Pact's global keys whose\n"
        "accounts hold the reserves they claim. App ids only grow, so no app can\n"
        'join this range: the list is final."""\n\n'
        f"LEGACY_POOLS = frozenset({{\n{rows}\n}})\n",
        encoding="utf-8", newline="\n")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
