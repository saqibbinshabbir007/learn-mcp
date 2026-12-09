-- Stockroom Inventory's own Neon database. The tables are owned by the
-- migration role (neondb_owner on Neon). The Worker connects through
-- Hyperdrive as stockroom_app: it can log in, but cannot bypass row-level
-- security, create objects or manage roles. Its password is set separately
-- (npm run db:app-password), never in a migration.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;
-- Nothing in public can be executed by default; functions are granted one by one.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
