-- Step 15: events (io.modelcontextprotocol/events) through a transactional outbox.
--
-- create_order writes its events here in the same transaction as the order,
-- so an event exists exactly when the order does: a rolled-back order leaves
-- no event, and a send that fails after the commit loses nothing, because the
-- relay publishes every row that is still unpublished.

CREATE TABLE event_outbox (
  org_id       text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  -- A per-company sequence, the poll cursor. Per company, not global, so a
  -- cursor says nothing about how busy other companies are. Assigned under
  -- the company's order-number lock, which every order already takes.
  seq          bigint NOT NULL CHECK (seq > 0),
  event_id     uuid NOT NULL DEFAULT gen_random_uuid(),
  -- What makes two events the same: order:<id>, or threshold:<month>:<amount>.
  -- A second insert for the same key does nothing, so a threshold is announced once.
  dedupe_key   text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 200),
  name         text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 4096),
  -- The tenant envelope of the request that caused the event.
  user_id      text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 64),
  request_id   text NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Set by the relay once the event is on the delivery queue.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, dedupe_key),
  UNIQUE (org_id, event_id)
);
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, seq) WHERE published_at IS NULL;
CREATE INDEX event_outbox_by_name ON event_outbox (org_id, name, seq);

-- Who in a company has a webhook subscription to which event: the relay's
-- fan-out list. The subscription itself (URL, secret, what was delivered)
-- lives in the subscriber's UserState Durable Object, never here.
CREATE TABLE event_subscribers (
  org_id     text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  sub_id     text NOT NULL CHECK (sub_id ~ '^sub_[0-9a-f]{24}$'),
  user_id    text NOT NULL CHECK (length(user_id) BETWEEN 1 AND 64),
  name       text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, sub_id)
);
CREATE INDEX event_subscribers_by_name ON event_subscribers (org_id, name, expires_at);

-- The same forced policy as every other business table (0007).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['event_outbox', 'event_subscribers']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I FOR ALL TO PUBLIC
      USING (org_id = current_setting('app.tenant_id', true))
      WITH CHECK (org_id = current_setting('app.tenant_id', true))$p$, t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, stockroom_app', t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM CURRENT_USER', t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON event_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON event_subscribers TO stockroom_app;

-- The monthly sales amount that raises sales.threshold_reached, per company.
-- (sales_threshold, from step 7, is the size of one large order.)
ALTER TABLE company_settings
  ADD COLUMN monthly_sales_threshold numeric(14, 2) NOT NULL DEFAULT 1000000 CHECK (monthly_sales_threshold > 0);
