-- Step 12: bulk order imports through a queue. One row per import, and one
-- row per CSV line once a consumer has handled it, keyed by import and row
-- number, so a message delivered twice records each line once.

CREATE TABLE imports (
  org_id         text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  import_id      uuid NOT NULL DEFAULT gen_random_uuid(),
  started_by     text NOT NULL CHECK (length(started_by) BETWEEN 1 AND 64),
  total_rows     integer NOT NULL CHECK (total_rows BETWEEN 1 AND 1000),
  -- running: rows still queued. finished: every row is done or failed.
  -- refused: the person who started it may no longer import, so it stopped.
  status         text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused')),
  refused_reason text CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);
CREATE INDEX imports_started_by ON imports (org_id, started_by, created_at DESC);

CREATE TABLE import_rows (
  org_id    text NOT NULL,
  import_id uuid NOT NULL,
  row_no    integer NOT NULL CHECK (row_no BETWEEN 1 AND 1000),
  status    text NOT NULL CHECK (status IN ('done', 'failed')),
  order_no  text,
  error     text CHECK (length(error) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

-- The same forced policy as every other business table (0007).
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON imports, import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM CURRENT_USER;
