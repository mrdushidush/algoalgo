-- Hands the app's database objects to a role without superuser (the app's
-- DSN logs in as it), so a compromised app can't run COPY ... TO PROGRAM
-- or read other databases. Run as the superuser `adx`, after
--   SET adx.app_role = 'adx_app';
-- in the same session; the role must exist (deploy/README.md, "Database
-- role"). Safe to run again. Undo: point ADX_DSN back at `adx`, which as
-- superuser reaches everything whoever owns it.
--
-- The app runs adx/db/schema.sql at every start (IF NOT EXISTS throughout),
-- so the role owns what it creates and may create in `public`. TimescaleDB
-- carries an owner change to a hypertable's chunks and a continuous
-- aggregate's internal objects. The refresh policies' jobs keep `adx` as
-- their owner and run as it.

DO $$
DECLARE
    app  text := current_setting('adx.app_role');
    r    record;
    kind text;
BEGIN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app);
    EXECUTE format('GRANT USAGE, CREATE ON SCHEMA public TO %I', app);
    FOR r IN
        SELECT c.oid::regclass AS rel, c.relkind,
               EXISTS (SELECT 1 FROM timescaledb_information.continuous_aggregates a
                       WHERE a.view_schema = 'public' AND a.view_name = c.relname) AS cagg
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p', 'v', 'm')
          AND pg_get_userbyid(c.relowner) <> app
        -- Tables first: the aggregates are built on them.
        ORDER BY c.relkind IN ('v', 'm'), c.relname
    LOOP
        kind := CASE WHEN r.cagg OR r.relkind = 'm' THEN 'MATERIALIZED VIEW'
                     WHEN r.relkind = 'v' THEN 'VIEW'
                     ELSE 'TABLE' END;
        EXECUTE format('ALTER %s %s OWNER TO %I', kind, r.rel, app);
        RAISE NOTICE '% % -> %', kind, r.rel, app;
    END LOOP;
END $$;
