"""The `store` fixture: an emptied test database (ADX_TEST_DSN, from the
environment or .env). Tests that use it are skipped when it isn't set or
can't be reached."""

import os
from urllib.parse import urlparse

import pytest

import adx.config  # noqa: F401  (loads .env)


@pytest.fixture
async def store():
    from adx.db.store import Store

    dsn = os.environ.get("ADX_TEST_DSN")
    if not dsn:
        pytest.skip("ADX_TEST_DSN is not set")
    if not urlparse(dsn).path.rstrip("/").endswith("_test"):
        pytest.fail("ADX_TEST_DSN must name a database ending in _test: the tests empty it")
    try:
        s = await Store.open(dsn)
    except Exception as e:  # unreachable (no tunnel), refused, ...
        pytest.skip(f"test database unreachable: {e}")
    async with s._pool.acquire() as c:
        await c.execute("TRUNCATE blocks, swaps, pools, assets, cursors, source_usage, ticks, "
                        "social_watch, social_like, social_visit, donations")
        # What the candle views materialized from earlier runs.
        await c.execute("TRUNCATE candles_1m, candles_5m, candles_1h, candles_1d")
    yield s
    await s.close()
