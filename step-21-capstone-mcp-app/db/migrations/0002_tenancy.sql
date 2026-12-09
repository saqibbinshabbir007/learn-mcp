-- Where each company's data lives, and its settings. Every company is in this
-- shared database (the enterprise tier was not chosen for this product), but
-- the tenant router still reads tenants, so a dedicated database can be added
-- later without changing a tool.
CREATE TABLE tenants (
  org_id             text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  tier               text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  hyperdrive_binding text CHECK (hyperdrive_binding ~ '^HYPERDRIVE_TENANT_[A-Z0-9_]+$'),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((tier = 'dedicated') = (hyperdrive_binding IS NOT NULL))
);

CREATE TABLE company_settings (
  org_id        text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  currency      text NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  -- Days the purchase-order Workflow waits for a delivery before each reminder.
  reminder_days integer NOT NULL DEFAULT 2 CHECK (reminder_days BETWEEN 1 AND 14),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 64)
);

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

GRANT SELECT ON tenants TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON tenants, company_settings FROM CURRENT_USER;
