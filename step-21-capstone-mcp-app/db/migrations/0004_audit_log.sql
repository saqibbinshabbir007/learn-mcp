-- An audit log (from step 16) of tool calls. One row per call: who, which tool,
-- when, the outcome and how long it took. Never arguments, results, tokens or
-- personal data: the arguments can hold customer details and the log is kept
-- longer than they are.
CREATE TABLE audit_log (
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  id          bigint GENERATED ALWAYS AS IDENTITY,
  at          timestamptz NOT NULL DEFAULT now(),
  user_id     text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 64),
  client_id   text CHECK (length(client_id) <= 200),
  tool        text NOT NULL CHECK (length(tool) BETWEEN 1 AND 64),
  outcome     text NOT NULL CHECK (outcome IN ('ok', 'error', 'refused', 'rate_limited', 'input_required')),
  request_id  text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  duration_ms integer CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX audit_log_recent ON audit_log (org_id, at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Append-only for the connector: it can add and read rows, never change or delete them.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
REVOKE TRUNCATE ON audit_log FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;
