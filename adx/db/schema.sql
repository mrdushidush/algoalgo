-- The adx schema, applied at every start (each statement is idempotent).
--
-- blocks and swaps are the record: what the chain did, including each
-- pool's reserves after each swap. Prices, values, trades and candles are
-- derived from them and can be recomputed from the database alone.

CREATE EXTENSION IF NOT EXISTS timescaledb;

-- Where each writer got to. 'follow' is the live follower; 'backfill' is a
-- resumable job storing [.., target]. A writer moves its cursor in the same
-- transaction as the rows, so a restart never skips or half-stores a round.
CREATE TABLE IF NOT EXISTS cursors (
    name    text PRIMARY KEY,
    round   bigint NOT NULL,          -- last round stored
    target  bigint,                   -- backfill: the last round to store
    updated timestamptz NOT NULL DEFAULT now()
);

-- Every stored round, swaps or not: the live page's block strip, and the
-- way to find rounds we never stored (`adx gaps`).
CREATE TABLE IF NOT EXISTS blocks (
    round bigint PRIMARY KEY,
    ts    timestamptz NOT NULL,
    txns  integer NOT NULL,           -- top-level txns
    tc    bigint NOT NULL,            -- the chain's txn counter after the block
    swaps integer NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_ts ON blocks (ts);

CREATE TABLE IF NOT EXISTS swaps (
    ts          timestamptz NOT NULL,
    round       bigint NOT NULL,
    txn_offset  bigint NOT NULL,      -- the chain's txn counter at the swap call (Vestige's offset)
    grp         text,                 -- base64 group id; NULL outside a group
    top_index   integer NOT NULL,     -- payset position of the top-level txn
    protocol_id smallint NOT NULL,    -- Vestige's protocol ids
    pool        text NOT NULL,        -- pool address (Tinyman) or app address (Pact)
    app_id      bigint NOT NULL,
    trader      text NOT NULL,        -- sender of the top-level txn
    executor    text,                 -- the swap call's sender when a contract made it
    via_app     bigint,               -- the top-level app that made it as an inner txn
    asset_in    bigint NOT NULL,
    amount_in   numeric(20, 0) NOT NULL,   -- base units (uint64)
    asset_out   bigint NOT NULL,
    amount_out  numeric(20, 0) NOT NULL,
    reserve_in  numeric(20, 0),       -- the pool's reserves after the swap
    reserve_out numeric(20, 0),
    fee         numeric(20, 0) NOT NULL DEFAULT 0,
    usd         double precision,     -- derived: the swap's value then
    algo_usd    double precision,     -- derived: ALGO/USD at the block
    UNIQUE (txn_offset, ts)
);
SELECT create_hypertable('swaps', by_range('ts', INTERVAL '7 days'), if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS swaps_pool ON swaps (pool, ts DESC, txn_offset DESC);
CREATE INDEX IF NOT EXISTS swaps_trader ON swaps (trader, ts DESC);
CREATE INDEX IF NOT EXISTS swaps_asset_in ON swaps (asset_in, ts DESC);
CREATE INDEX IF NOT EXISTS swaps_asset_out ON swaps (asset_out, ts DESC);
-- The compatible API's /swaps: by executor, and the biggest first.
CREATE INDEX IF NOT EXISTS swaps_executor ON swaps (executor, ts DESC) WHERE executor IS NOT NULL;
CREATE INDEX IF NOT EXISTS swaps_usd ON swaps (usd DESC NULLS LAST, txn_offset DESC);
-- One asset's biggest: without these, a rare asset's walked the whole of
-- swaps_usd, and a common one's were all sorted (12-10: 503 after 3 s).
CREATE INDEX IF NOT EXISTS swaps_asset_in_usd ON swaps (asset_in, usd DESC NULLS LAST, txn_offset DESC);
CREATE INDEX IF NOT EXISTS swaps_asset_out_usd ON swaps (asset_out, usd DESC NULLS LAST, txn_offset DESC);

-- Every pool that has traded, with its reserves as of its latest stored swap.
CREATE TABLE IF NOT EXISTS pools (
    address     text PRIMARY KEY,
    protocol_id smallint NOT NULL,
    app_id      bigint NOT NULL,
    asset_1     bigint NOT NULL,      -- the higher id (Vestige's order)
    asset_2     bigint NOT NULL,
    reserve_1   numeric(20, 0) NOT NULL,
    reserve_2   numeric(20, 0) NOT NULL,
    round       bigint NOT NULL,      -- the reserves are as of this round
    first_round bigint NOT NULL       -- its first stored swap
);
CREATE INDEX IF NOT EXISTS pools_asset_1 ON pools (asset_1);
CREATE INDEX IF NOT EXISTS pools_asset_2 ON pools (asset_2);
-- Read from the pool's own state by adx.market.enrich (NULL until then):
ALTER TABLE pools ADD COLUMN IF NOT EXISTS token_id bigint;              -- its LP token
ALTER TABLE pools ADD COLUMN IF NOT EXISTS token_supply numeric(20, 0);  -- LP tokens issued, at info_ts
ALTER TABLE pools ADD COLUMN IF NOT EXISTS fee_ppm integer;              -- swap fee, parts per million
ALTER TABLE pools ADD COLUMN IF NOT EXISTS info_ts timestamptz;          -- when those were read
ALTER TABLE pools ADD COLUMN IF NOT EXISTS created_ts timestamptz;       -- its LP token's creation

-- Requests and bytes (compressed, as received) each process sent to its
-- block source per UTC day. Nodely's free quota is per IP, shared with
-- anything else on the server's IP: this is how we see and cap our share.
CREATE TABLE IF NOT EXISTS source_usage (
    day      date NOT NULL,
    source   text NOT NULL,           -- 'follow', 'backfill'
    requests bigint NOT NULL,
    bytes    bigint NOT NULL,
    updated  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, source)
);

-- ASA metadata, read once per asset from algod (and Tinyman's public list).
CREATE TABLE IF NOT EXISTS assets (
    id       bigint PRIMARY KEY,
    ticker   text NOT NULL,
    name     text NOT NULL,
    decimals integer NOT NULL,
    total    numeric(20, 0) NOT NULL,
    url      text NOT NULL,
    creator  text NOT NULL,
    listed   boolean NOT NULL,
    logo     text,
    updated  timestamptz NOT NULL DEFAULT now()
);
-- From the indexer, by adx.market.enrich (NULL until then): the asset's
-- role addresses (NULL also when unset; `roles_read` tells them apart)
-- and when it was created.
-- (role_ prefixes: FREEZE is reserved in Postgres.)
ALTER TABLE assets ADD COLUMN IF NOT EXISTS role_manager text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS role_reserve text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS role_freeze text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS role_clawback text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS roles_read boolean NOT NULL DEFAULT false;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS created_round bigint;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS created_ts timestamptz;
-- What its reserve address holds of it (base units; 0 when not opted in)
-- and when that was read, by adx.market.enrich: circulating supply is the
-- total less that. NULL until read.
ALTER TABLE assets ADD COLUMN IF NOT EXISTS reserve_amount numeric(20, 0);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS reserve_ts timestamptz;

-- Each asset's price after every block that traded it, and what traded it
-- there (adx.market.ticks): the source of the candles below. Derived from
-- swaps and reserves; `adx ticks` recomputes it for stored rounds.
CREATE TABLE IF NOT EXISTS ticks (
    ts       timestamptz NOT NULL,
    round    bigint NOT NULL,
    asset    bigint NOT NULL,
    usd      double precision NOT NULL,   -- price after the block: its deepest pool's mid
    algo     double precision NOT NULL,
    depth    double precision,            -- ALGO on the far side of that pool; NULL: ALGO, stables
    swaps    integer NOT NULL,            -- swaps touching it, in every pool
    vol      double precision NOT NULL,   -- their value, USD
    vol_algo double precision NOT NULL,   -- the same in ALGO at the block's ALGO/USD
    buy      double precision NOT NULL,   -- USD of it bought
    sell     double precision NOT NULL,
    units    double precision,            -- whole units of it those swaps moved
    lockup   double precision,            -- whole units of it in every known pool after the block
    UNIQUE (asset, round, ts)
);
SELECT create_hypertable('ticks', by_range('ts', INTERVAL '7 days'), if_not_exists => TRUE);
-- Added 12-10 for the Vestige-compatible API (volume in the asset's own
-- units, TVL history); NULL on older rows until `adx ticks --update`.
ALTER TABLE ticks ADD COLUMN IF NOT EXISTS units double precision;
ALTER TABLE ticks ADD COLUMN IF NOT EXISTS lockup double precision;

-- Candles: continuous aggregates over ticks, each interval built on the
-- one below, real-time (the newest buckets are aggregated at query time).
-- open/high/low/close are prices after blocks; the API opens each candle
-- at the previous one's close. An edit here needs the views dropped (IF
-- NOT EXISTS keeps the old definition): the block below drops views that
-- lack the newest column, and Store.migrate materializes the new ones.
DO $$
BEGIN
    IF to_regclass('candles_1m') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = 'candles_1m'
              AND column_name = 'lockup') THEN
        DROP MATERIALIZED VIEW candles_1d;
        DROP MATERIALIZED VIEW candles_1h;
        DROP MATERIALIZED VIEW candles_5m;
        DROP MATERIALIZED VIEW candles_1m;
    END IF;
END $$;

CREATE MATERIALIZED VIEW IF NOT EXISTS candles_1m
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 minute', ts) AS bucket, asset,
       first(usd, round) AS open, max(usd) AS high, min(usd) AS low, last(usd, round) AS close,
       first(algo, round) AS open_algo, max(algo) AS high_algo, min(algo) AS low_algo,
       last(algo, round) AS close_algo,
       last(depth, round) AS depth,
       sum(swaps) AS swaps, sum(vol) AS vol, sum(vol_algo) AS vol_algo,
       sum(buy) AS buy, sum(sell) AS sell,
       sum(units) AS units, last(lockup, round) AS lockup
FROM ticks GROUP BY 1, 2 WITH NO DATA;

CREATE MATERIALIZED VIEW IF NOT EXISTS candles_5m
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '5 minutes', bucket) AS bucket, asset,
       first(open, bucket) AS open, max(high) AS high, min(low) AS low, last(close, bucket) AS close,
       first(open_algo, bucket) AS open_algo, max(high_algo) AS high_algo,
       min(low_algo) AS low_algo, last(close_algo, bucket) AS close_algo,
       last(depth, bucket) AS depth,
       sum(swaps) AS swaps, sum(vol) AS vol, sum(vol_algo) AS vol_algo,
       sum(buy) AS buy, sum(sell) AS sell,
       sum(units) AS units, last(lockup, bucket) AS lockup
FROM candles_1m GROUP BY 1, 2 WITH NO DATA;

CREATE MATERIALIZED VIEW IF NOT EXISTS candles_1h
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 hour', bucket) AS bucket, asset,
       first(open, bucket) AS open, max(high) AS high, min(low) AS low, last(close, bucket) AS close,
       first(open_algo, bucket) AS open_algo, max(high_algo) AS high_algo,
       min(low_algo) AS low_algo, last(close_algo, bucket) AS close_algo,
       last(depth, bucket) AS depth,
       sum(swaps) AS swaps, sum(vol) AS vol, sum(vol_algo) AS vol_algo,
       sum(buy) AS buy, sum(sell) AS sell,
       sum(units) AS units, last(lockup, bucket) AS lockup
FROM candles_5m GROUP BY 1, 2 WITH NO DATA;

CREATE MATERIALIZED VIEW IF NOT EXISTS candles_1d
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT time_bucket(INTERVAL '1 day', bucket) AS bucket, asset,
       first(open, bucket) AS open, max(high) AS high, min(low) AS low, last(close, bucket) AS close,
       first(open_algo, bucket) AS open_algo, max(high_algo) AS high_algo,
       min(low_algo) AS low_algo, last(close_algo, bucket) AS close_algo,
       last(depth, bucket) AS depth,
       sum(swaps) AS swaps, sum(vol) AS vol, sum(vol_algo) AS vol_algo,
       sum(buy) AS buy, sum(sell) AS sell,
       sum(units) AS units, last(lockup, bucket) AS lockup
FROM candles_1h GROUP BY 1, 2 WITH NO DATA;

-- Refreshed in the background a little behind each level's newest bucket;
-- a backfill refreshes its own range (Store.refresh_candles).
SELECT add_continuous_aggregate_policy('candles_1m', start_offset => INTERVAL '3 hours',
    end_offset => INTERVAL '1 minute', schedule_interval => INTERVAL '1 minute',
    if_not_exists => TRUE);
SELECT add_continuous_aggregate_policy('candles_5m', start_offset => INTERVAL '1 day',
    end_offset => INTERVAL '5 minutes', schedule_interval => INTERVAL '5 minutes',
    if_not_exists => TRUE);
SELECT add_continuous_aggregate_policy('candles_1h', start_offset => INTERVAL '3 days',
    end_offset => INTERVAL '1 hour', schedule_interval => INTERVAL '30 minutes',
    if_not_exists => TRUE);
SELECT add_continuous_aggregate_policy('candles_1d', start_offset => INTERVAL '10 days',
    end_offset => INTERVAL '1 day', schedule_interval => INTERVAL '3 hours',
    if_not_exists => TRUE);

-- People (adx/social.py). Anonymous: `visitor` is 16 bytes of the SHA-256
-- of a random id the page made; no IPs, no names. Small tables, plain ones.
CREATE TABLE IF NOT EXISTS social_watch (
    asset   bigint NOT NULL,
    visitor bytea NOT NULL,
    ts      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (asset, visitor)
);
CREATE TABLE IF NOT EXISTS social_like (
    asset   bigint NOT NULL,
    visitor bytea NOT NULL,
    ts      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (asset, visitor)
);
CREATE INDEX IF NOT EXISTS social_like_visitor ON social_like (visitor);
-- One row per visitor per UTC day; human: the page saw real input, or
-- stayed visible and focused for a while.
CREATE TABLE IF NOT EXISTS social_visit (
    day      date NOT NULL,
    visitor  bytea NOT NULL,
    human    boolean NOT NULL DEFAULT false,
    first_ts timestamptz NOT NULL DEFAULT now(),
    last_ts  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (day, visitor)
);
-- Payments to ADX_DONATION_ADDRESS, from the blocks the follower reads.
CREATE TABLE IF NOT EXISTS donations (
    txn_offset   bigint PRIMARY KEY,
    round        bigint NOT NULL,
    ts           timestamptz NOT NULL,
    sender       text NOT NULL,
    asset        bigint NOT NULL,
    amount       numeric(20, 0),           -- microALGO, for ALGO only
    amount_units float8 NOT NULL,          -- whole units
    usd          float8                    -- its value when it landed
);

-- The live chat (adx/chat.py): one room. `visitor` as in the social tables;
-- no IPs. Rows older than 30 days are deleted (their reports with them).
CREATE TABLE IF NOT EXISTS chat_msg (
    id        bigserial PRIMARY KEY,
    ts        timestamptz NOT NULL DEFAULT now(),
    visitor   bytea NOT NULL,
    body      text NOT NULL,
    assets    text,                        -- JSON: $TICKER -> asset id, read when posted
    moderator boolean NOT NULL DEFAULT false,
    hidden    boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS chat_msg_ts ON chat_msg (ts);
CREATE TABLE IF NOT EXISTS chat_report (
    msg     bigint NOT NULL REFERENCES chat_msg (id) ON DELETE CASCADE,
    visitor bytea NOT NULL,
    PRIMARY KEY (msg, visitor)
);
CREATE TABLE IF NOT EXISTS chat_mute (
    visitor bytea PRIMARY KEY,
    until   timestamptz                    -- NULL: for good
);
-- What handles are made with (adx.chat.handle), made at the first start. A
-- new one renames everybody.
CREATE TABLE IF NOT EXISTS chat_key (
    one boolean PRIMARY KEY DEFAULT true CHECK (one),
    key bytea NOT NULL
);
