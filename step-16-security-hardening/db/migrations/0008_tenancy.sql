-- 0008: where each company's data lives, and each company's own settings.
--
-- This file runs on every database: the shared one and each dedicated company
-- database, so they keep the same schema. The tenants table is only read in
-- the shared database; elsewhere it stays empty.

-- One row per company that is not on the default shared tier. A company with
-- no row is shared. A dedicated company names the Hyperdrive binding of its
-- own database; the Worker only accepts names of the form HYPERDRIVE_TENANT_*.
CREATE TABLE tenants (
  org_id             text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  tier               text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  hyperdrive_binding text CHECK (hyperdrive_binding ~ '^HYPERDRIVE_TENANT_[A-Z0-9_]+$'),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((tier = 'dedicated') = (hyperdrive_binding IS NOT NULL))
);

-- Per-company settings. A company without a row uses the defaults below
-- (Pakistan's fiscal year starts in July).
CREATE TABLE company_settings (
  org_id                  text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  currency                text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month integer NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(14, 2) NOT NULL DEFAULT 100000 CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 64)
);

-- The same forced policy as every other business table (0007).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.tenants', 'public.company_settings']
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

-- The Worker may read its own company's placement but never change it: moving
-- a company is an owner's job (scripts/dedicate-tenant.ts).
GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM CURRENT_USER;
