"""adx serve | tail | backfill | history | ticks | gaps | db

    adx serve      ingest + API in one process (dev): http://127.0.0.1:8400
    adx tail       the live trade tape in the terminal (no API, no database)
    adx backfill   store past rounds: --days N before the oldest stored one,
                   --from R --to R, --gaps; with no range, resume the saved job
    adx ticks      derive ticks (candles) of stored rounds from the database;
                   --update puts units and lockup on stored ticks without them
                   (once, after the deploy that added those columns);
                   --heal prices stored rounds again with the current code
    adx history    past rounds from the indexer, only the DEX txns (~10x less
                   than blocks): fetch (to disk, resumable), check (against
                   stored rounds, writes nothing), import
    adx gaps       runs of rounds missing between stored ones
    adx db         what is stored: rounds, swaps, pools, cursors, size
"""

import argparse
import asyncio
import logging
import sys
import time

from adx.config import settings


def _serve(args) -> None:
    import uvicorn

    from adx.api.app import WS_MAX_BYTES, create_app
    from adx.api.wsguard import GuardedWebSocket

    uvicorn.run(create_app(settings), host=args.host or settings.api_host,
                port=args.port or settings.api_port, log_level="info",
                ws=GuardedWebSocket, ws_max_size=WS_MAX_BYTES, server_header=False)


def _fmt_amount(x: float) -> str:
    if x >= 1e9:
        return f"{x / 1e9:.2f}B"
    if x >= 1e6:
        return f"{x / 1e6:.2f}M"
    if x >= 1e4:
        return f"{x / 1e3:.1f}k"
    if x >= 1:
        return f"{x:,.2f}"
    return f"{x:.4g}"


TIER_MARKS = ["  ", "~ ", "≈ ", "▲ ", "█ "]


def _tail(args) -> None:
    from adx.chain.algod import Algod
    from adx.ingest import Ingest

    use_color = sys.stdout.isatty()
    green = "\x1b[32m" if use_color else ""
    red = "\x1b[31m" if use_color else ""
    yellow = "\x1b[33m" if use_color else ""
    dim = "\x1b[2m" if use_color else ""
    reset = "\x1b[0m" if use_color else ""

    async def main():
        algod = Algod(settings.algod_url, settings.algod_token)
        ing = Ingest(algod, settings.data_dir, args.minutes * 60, settings.fetch_concurrency)
        q = ing.hub.subscribe()
        task = asyncio.create_task(ing.run())
        print(f"warming up on the last {args.minutes} min of blocks…", flush=True)
        try:
            while True:
                msg = await q.get()
                if msg is None:
                    q = ing.hub.subscribe()
                    continue
                import json
                ev = json.loads(msg)
                if ev["t"] == "snapshot":
                    t = ev["totals"]
                    print(f"live at round {ev['round']}: ALGO ${ev['algoUsd']:.4f}; last hour "
                          f"{t['swaps']} swaps, ${t['volume']:,.0f}, {t['traders']} traders, "
                          f"{t['arbs']} arb cycles", flush=True)
                    continue
                meta = ev["meta"]

                def tk(a):
                    m = meta.get(str(a))
                    return m["ticker"] if m else f"#{a}"

                print(f"{dim}── round {ev['round']}  {ev['swaps']} swaps  "
                      f"${ev['usd']:,.0f}  ALGO ${ev['algoUsd']:.4f}{reset}", flush=True)
                for r in ev["trades"]:
                    if args.hide_bots and r["bot"]:
                        continue
                    usd = f"${r['usd']:,.2f}" if r["usd"] is not None else "$?"
                    route = " → ".join(tk(a) for a in r["path"])
                    who = r["trader"][:6] + ("·bot" if r["bot"] else "")
                    n = f" ×{r['n']}" if r["n"] > 1 else ""
                    if r["side"] == "arb":
                        p = r.get("profit") or 0
                        print(f"  {yellow}⚡ ARB {route}  {p:+.4g} {tk(r['path'][0])}"
                              f"{reset}  {dim}{who}{reset}")
                        continue
                    col = green if r["side"] == "buy" else red
                    base_amt = r["out"][1] if r["side"] == "buy" else r["in"][1]
                    print(f"  {TIER_MARKS[r['tier']]}{col}{r['side'].upper():4}{reset} "
                          f"{_fmt_amount(base_amt):>9} {tk(r['base']):<8} {usd:>11}  "
                          f"{dim}{route}  {'+'.join(r['venues'])}{n}  {who}{reset}", flush=True)
        finally:
            task.cancel()
            await algod.close()

    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass


def _store_cmd(fn) -> None:
    """Run fn(store, algod) with the configured database."""
    from adx.chain.algod import Algod, Usage
    from adx.db.store import Store

    if not settings.dsn:
        sys.exit("ADX_DSN is not set (env or .env)")

    async def main():
        store = await Store.open(settings.dsn)
        algod = Algod(settings.algod_url, settings.algod_token, usage=Usage(
            settings.daily_requests, int(settings.daily_gb * 1e9)), max_rate=settings.max_rate)
        try:
            await fn(store, algod)
        finally:
            await algod.close()
            await store.close()

    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass


def _backfill(args) -> None:
    from adx.backfill import ROUNDS_PER_DAY, Backfill

    async def run(store, algod):
        bf = Backfill(algod, store, args.concurrency or settings.fetch_concurrency)
        if args.gaps:
            n = await bf.fill_gaps()
            print(f"filled {n} gap(s)")
        elif args.days or args.from_round:
            if args.days:
                b = await store.bounds()
                last = (b.first if b else await algod.last_round()) - 1
                first = last - int(args.days * ROUNDS_PER_DAY) + 1
            else:
                first, last = args.from_round, args.to_round or await algod.last_round()
            if first > last:
                sys.exit(f"nothing to do: {first} > {last}")
            await bf.start(first, last)
        elif not await bf.resume():
            print("no backfill job to resume; pass --days N, --from R [--to R] or --gaps")

    _store_cmd(run)


def _history(args) -> None:
    """adx history fetch | check | import (adx.history)."""
    from pathlib import Path

    from adx.backfill import ROUNDS_PER_DAY
    from adx.chain.algod import Algod, Usage
    from adx.db.store import Store
    from adx.history import HISTORY, Archive, check, import_rounds, pool_addresses

    archive = Archive(Path(args.dir) if args.dir else settings.data_dir / "history")

    async def rounds(store) -> tuple[int, int]:
        if args.days:
            b = await store.bounds() if store is not None else None
            if b is None:
                sys.exit("--days needs the database (ADX_DSN): it counts back from the oldest "
                         "stored round")
            last = b.first - 1
            return last - int(args.days * ROUNDS_PER_DAY) + 1, last
        if args.from_round and args.to_round:
            return args.from_round, args.to_round
        if archive.manifest:
            return archive.first, archive.last
        sys.exit("pass --days N, or --from R --to R")

    async def main():
        # Only the import writes; fetch and check read. None of them migrates:
        # the schema is the server app's.
        store = (await Store.open(settings.dsn, read_only=args.step != "import", migrate=False)
                 if settings.dsn else None)
        try:
            if args.step == "fetch":
                idx = Algod(settings.indexer_url, settings.indexer_token, usage=Usage(
                    args.max_requests, int(args.max_gb * 1e9)), max_rate=args.rate)
                try:
                    first, last = await rounds(store)
                    if not archive.manifest:
                        if store is None:
                            logging.warning("no database (ADX_DSN): Tinyman V1.1 pools are "
                                            "only those the database would list")
                        archive.plan(first, last, await pool_addresses(idx, store))
                    else:
                        archive.plan(first, last, [])
                    await archive.fetch(idx, args.concurrency)
                finally:
                    await idx.close()
                return
            if store is None:
                sys.exit("ADX_DSN is not set (env or .env)")
            algod = Algod(settings.algod_url, settings.algod_token, usage=Usage(
                settings.daily_requests, int(settings.daily_gb * 1e9)), max_rate=settings.max_rate)
            try:
                if args.step == "check":
                    lo, hi = await rounds(store)
                    await check(archive, store, algod, lo, hi, warm=args.warm)
                else:
                    name = args.cursor or HISTORY
                    cur = await store.cursor(name)
                    if not (args.days or args.from_round) and cur and cur.target \
                            and cur.round < cur.target:
                        lo, hi = cur.round + 1, cur.target      # resume
                    else:
                        lo, hi = await rounds(store)
                    await import_rounds(archive, store, algod, lo, hi, duty=args.duty,
                                        cursor=name, warm=args.warm)
            finally:
                await algod.close()
        finally:
            if store is not None:
                await store.close()

    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass


def _ticks(args) -> None:
    from adx.backfill import derive_ticks

    async def run(store, _algod):
        b = await store.bounds()
        if b is None:
            sys.exit("no rounds stored")
        if args.update and args.heal:
            sys.exit("--update or --heal, not both")
        first = args.from_round or b.first
        if args.to_round:
            last = args.to_round
        elif args.update or args.heal:
            last = b.last
        else:
            # Up to the rounds the follower already wrote ticks for.
            t = await store.first_tick_round()
            last = b.last if t is None else t - 1
        if first > last:
            sys.exit(f"nothing to do: {first} > {last}")
        n = await derive_ticks(store, first, last, fill=args.update, heal=args.heal)
        what = ("filled with units and lockup" if args.update
                else "replaced, swap values rewritten" if args.heal else "written")
        print(f"{n} ticks {what} for rounds {first}..{last}")

    _store_cmd(run)


def _gaps(args) -> None:
    async def run(store, _algod):
        gaps = await store.gaps()
        for lo, hi in gaps:
            print(f"{lo}..{hi}  ({hi - lo + 1} rounds)")
        print(f"{len(gaps)} gap(s), {sum(hi - lo + 1 for lo, hi in gaps)} rounds")

    _store_cmd(run)


def _db(args) -> None:
    async def run(store, algod):
        b = await store.bounds()
        st = await store.stats()
        tip = await algod.last_round()
        if b is None:
            print("no rounds stored")
        else:
            print(f"rounds {b.first}..{b.last}: {b.blocks} stored, "
                  f"{b.last - b.first + 1 - b.blocks} missing; tip {tip} ({tip - b.last} behind)")
        print(f"swaps {st['swaps']}, pools {st['pools']}, assets {st['assets']}, "
              f"{st['bytes'] / 2**20:.1f} MiB")
        for name, c in (await store.cursors()).items():
            tgt = f" of {c.target}" if c.target is not None else ""
            print(f"cursor {name}: {c.round}{tgt} at {c.updated:%Y-%m-%d %H:%M:%S} UTC")
        # What we took from the block source today, against our caps and
        # Nodely's free quota per IP (shared by anything else on this IP).
        from adx.chain.algod import utc_day

        day = utc_day()
        usage = await store.usage(day)
        quota_req, quota_gb = (200_000, 5.0) if day.isoformat() < "2027-01-01" else (128_000, 2.0)
        tot_req = sum(r for r, _ in usage.values())
        tot_gb = sum(b for _, b in usage.values()) / 1e9
        for src, (r, b) in sorted(usage.items()):
            print(f"source today ({day} UTC), {src}: {r} requests, {b / 1e9:.2f} GB "
                  f"(caps {settings.daily_requests} / {settings.daily_gb} GB per process)")
        share = max(tot_req / quota_req, tot_gb / quota_gb)
        print(f"  total {tot_req} requests, {tot_gb:.2f} GB = {100 * share:.0f}% of Nodely's free "
              f"quota per IP ({quota_req // 1000}k / {quota_gb:g} GB), before other users of this IP")
        if share >= 0.5:
            print("  WARNING: over half the IP's daily quota; anything else on this IP shares it")

    _store_cmd(run)


def main() -> None:
    ap = argparse.ArgumentParser(prog="adx")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve", help="ingest + API (dev)")
    s.add_argument("--host")
    s.add_argument("--port", type=int)
    s.set_defaults(func=_serve)
    t = sub.add_parser("tail", help="live trade tape in the terminal")
    t.add_argument("--minutes", type=int, default=2, help="warm-up window")
    t.add_argument("--hide-bots", action="store_true")
    t.set_defaults(func=_tail)
    b = sub.add_parser("backfill", help="store past rounds (resumable)")
    b.add_argument("--days", type=float, help="this many days before the oldest stored round")
    b.add_argument("--from", dest="from_round", type=int)
    b.add_argument("--to", dest="to_round", type=int, help="default: the tip")
    b.add_argument("--gaps", action="store_true", help="fill the gaps in stored rounds")
    b.add_argument("--concurrency", type=int, help="blocks fetched at once")
    b.set_defaults(func=_backfill)
    h = sub.add_parser("history", help="past rounds from the indexer: only the DEX txns "
                                       "(fetch to disk, check against stored rounds, import)")
    h.add_argument("step", choices=("fetch", "check", "import"))
    h.add_argument("--days", type=float, help="this many days before the oldest stored round")
    h.add_argument("--from", dest="from_round", type=int)
    h.add_argument("--to", dest="to_round", type=int)
    h.add_argument("--dir", help="the archive (default: DATA_DIR/history); one range each")
    h.add_argument("--concurrency", type=int, default=8, help="fetch: searches at once")
    h.add_argument("--rate", type=float, default=10.0, help="fetch: requests a second at most")
    h.add_argument("--max-gb", type=float, default=4.0,
                   help="fetch: GB a UTC day at most (as received, compressed)")
    h.add_argument("--max-requests", type=int, default=150_000, help="fetch: requests a UTC day")
    h.add_argument("--duty", type=float, default=0.5,
                   help="import: the share of the time the database spends on its writes at "
                        "most (the live app writes there too)")
    h.add_argument("--cursor", help="import: the progress cursor (default 'history'); one per "
                                    "part when several imports run at once over parts")
    h.add_argument("--warm", type=int, default=0,
                   help="import, check: rounds before --from run through first (not written or "
                        "compared), so prices stand at its start as they did (for a part "
                        "after the first)")
    h.set_defaults(func=_history)
    k = sub.add_parser("ticks", help="derive ticks (candles) for stored rounds, from the database")
    k.add_argument("--from", dest="from_round", type=int, help="default: the first stored round")
    k.add_argument("--to", dest="to_round", type=int,
                   help="default: the round before the first one with ticks")
    k.add_argument("--update", action="store_true",
                   help="put units and lockup on stored ticks that lack them (all stored "
                        "rounds by default); nothing else is written")
    k.add_argument("--heal", action="store_true",
                   help="price stored rounds again with the current code (all stored rounds "
                        "by default): their ticks are replaced and swap values rewritten")
    k.set_defaults(func=_ticks)
    g = sub.add_parser("gaps", help="list runs of rounds not stored")
    g.set_defaults(func=_gaps)
    d = sub.add_parser("db", help="what is stored")
    d.set_defaults(func=_db)
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)  # one line per block otherwise
    if args.cmd == "tail":
        logging.getLogger().setLevel(logging.WARNING)
    args.func(args)


if __name__ == "__main__":
    main()
