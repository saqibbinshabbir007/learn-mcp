-- Step 10: each company's own sales playbook, which the server renders into
-- that company's company-playbook skill. The text is written by a company
-- admin, so it is stored and served as data, never run as instructions.

CREATE TABLE company_playbooks (
  org_id                 text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  monthly_revenue_target numeric(14, 2) NOT NULL CHECK (monthly_revenue_target >= 0),
  targets_note           text NOT NULL DEFAULT '' CHECK (length(targets_note) <= 500),
  product_terms          text NOT NULL DEFAULT '' CHECK (length(product_terms) <= 1000),
  signoff_steps          text NOT NULL DEFAULT '' CHECK (length(signoff_steps) <= 1000),
  -- Goes up on every save, so the skill's text (and so its digest) changes too.
  version                integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  updated_by             text NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 64)
);

-- The same forced policy as every other business table (0007).
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_playbooks FROM CURRENT_USER;
