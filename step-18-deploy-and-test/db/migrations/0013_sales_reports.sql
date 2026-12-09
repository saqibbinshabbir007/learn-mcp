-- Step 13: yearly sales reports built by a Cloudflare Workflow. The tool
-- records the run here first, so a company can only ever reach its own runs:
-- every status and approval call looks the run up under row-level security.

CREATE TABLE sales_reports (
  org_id         text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  -- Also the Workflow instance ID.
  run_id         uuid NOT NULL,
  requested_by   text NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 64),
  year           integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running, then awaiting_approval once saved, then published; or refused,
  -- expired (no approval in time) or failed (a step ran out of retries).
  status         text NOT NULL DEFAULT 'running'
                 CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The step the run is on, in plain words, for get_report_status.
  stage          text NOT NULL DEFAULT 'starting' CHECK (length(stage) <= 100),
  summary        jsonb,
  approved_by    text CHECK (length(approved_by) <= 64),
  refused_reason text CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, run_id)
);
CREATE INDEX sales_reports_recent ON sales_reports (org_id, created_at DESC);

-- The same forced policy as every other business table (0007).
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_reports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON sales_reports FROM CURRENT_USER;
