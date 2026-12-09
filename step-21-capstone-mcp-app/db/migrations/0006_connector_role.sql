-- 0006: the connector role the Worker uses, and nothing more than it needs.
--
-- Two roles from now on:
--   * the owner (neondb_owner on Neon) runs migrations and owns the tables;
--   * stockroom_app, the connector, reads and writes business rows through
--     Hyperdrive. It cannot change the schema, and it has NOBYPASSRLS, so the
--     row-level security policies in 0007 always apply to it.
--
-- The role is created here, in SQL, on purpose. A role made in the Neon console
-- or API joins neon_superuser and gets BYPASSRLS, which skips every policy.
-- Its password is not in this file: scripts/set-app-password.ts sets it.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public, staging TO stockroom_app;

-- Business rows: read and write, no schema changes, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO stockroom_app;
-- The flat sheet is history: read only, for compare_designs.
GRANT SELECT ON staging.flat_sales TO stockroom_app;
-- Generated IDs for new customers, products and orders.
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;

-- Row-level security does not apply to TRUNCATE, so no role may use it on
-- business tables: not the connector, not PUBLIC, and not the owner either.
REVOKE TRUNCATE ON customers, categories, products, orders, order_items, staging.flat_sales FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON customers, categories, products, orders, order_items, staging.flat_sales FROM CURRENT_USER;

-- Functions run as their caller unless they are SECURITY DEFINER, which would
-- let a function skip the policies. None exist; this stops new ones being
-- callable by everyone by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- The step 5 read-only role is replaced by stockroom_app on this branch.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader') THEN
    REVOKE ALL ON customers, categories, products, orders, order_items, staging.flat_sales FROM stockroom_reader;
    REVOKE USAGE ON SCHEMA public, staging FROM stockroom_reader;
    ALTER ROLE stockroom_reader NOLOGIN;
  END IF;
END
$$;
