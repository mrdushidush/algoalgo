"""Save real mainnet blocks as test fixtures (tests/fixtures/blocks/<round>.msgpack).

    python scripts/save_fixture_blocks.py 67474111 ...   # these rounds
    python scripts/save_fixture_blocks.py --find 400      # scan recent blocks, keep one per case

Cases: a Tinyman fixed-input swap, a fixed-output swap that returned
change, a Tinyman swap made as an inner txn, a top-level Pact swap, an inner
Pact swap.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

from adx.chain.block import unpack_block, walk
from adx.decode import pact, tinyman_v2

NODE = "https://mainnet-api.4160.nodely.dev"
OUT = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "blocks"


def fetch(client: httpx.Client, rnd: int) -> bytes:
    r = client.get(f"{NODE}/v2/blocks/{rnd}", params={"format": "msgpack"})
    r.raise_for_status()
    return r.content


def cases(raw: bytes) -> set[str]:
    blk = unpack_block(raw)
    found = set()
    for ref in walk(blk):
        s = tinyman_v2.decode(ref, 0, 0)
        if s is not None:
            args = ref.txn.get("apaa") or []
            mode = args[1] if len(args) > 1 else b""
            if ref.depth:
                found.add("tinyman-inner")
            elif mode == b"fixed-output" and tinyman_v2.parse_logs(ref.dt.get("lg")).get("change"):
                found.add("tinyman-fixed-output-change")
            elif mode == b"fixed-input":
                found.add("tinyman-fixed-input")
            continue
        s = pact.decode(ref, 0, 0)
        if s is not None:
            found.add("pact-inner" if ref.depth else "pact-top")
    return found


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("rounds", nargs="*", type=int)
    ap.add_argument("--find", type=int, default=0, help="scan this many recent blocks")
    a = ap.parse_args()
    OUT.mkdir(parents=True, exist_ok=True)
    client = httpx.Client(timeout=30)
    for rnd in a.rounds:
        (OUT / f"{rnd}.msgpack").write_bytes(fetch(client, rnd))
        print("saved", rnd)
    if a.find:
        last = client.get(f"{NODE}/v2/status").json()["last-round"]
        rounds = range(last - a.find, last)
        want = {"tinyman-fixed-input", "tinyman-fixed-output-change", "tinyman-inner",
                "pact-top", "pact-inner"}
        with ThreadPoolExecutor(6) as ex:
            for rnd, raw in zip(rounds, ex.map(lambda r: fetch(client, r), rounds)):
                got = cases(raw) & want
                if got:
                    (OUT / f"{rnd}.msgpack").write_bytes(raw)
                    want -= got
                    print("saved", rnd, sorted(got))
                if not want:
                    break
        if want:
            print("not found:", sorted(want))


if __name__ == "__main__":
    main()
