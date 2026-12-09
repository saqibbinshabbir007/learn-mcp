-- 0005: what the Worker's database role may read.
--
-- The Worker connects as stockroom_reader, a role with no write rights: every
-- tool in this step is read-only, so the database itself refuses a write even
-- if a bug tried one. The role is created with a password by
-- scripts/create-reader-role.ts (a password never goes in a migration), and
-- that script grants the same rights. This migration only applies them when
-- the role already exists, so the migrations still run on a fresh test database.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_reader') THEN
    GRANT USAGE ON SCHEMA public, staging TO stockroom_reader;
    GRANT SELECT ON customers, categories, products, orders, order_items TO stockroom_reader;
    GRANT SELECT ON staging.flat_sales TO stockroom_reader;
  END IF;
END
$$;
