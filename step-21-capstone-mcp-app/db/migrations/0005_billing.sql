-- Plans and billing (from step 20), the self-serve billing extra.
--
-- Billing lives in the shared database for every company, dedicated ones too,
-- like the tenants table: Stripe's webhook arrives with no signed-in user, so
-- it must know where to look before it knows the company.
--
-- plans is the price list, the same for everyone, so it has no org_id.
-- company_plans, checkout_sessions and stripe_events are per company, under
-- forced row-level security like every business table.

CREATE TABLE plans (
  code            text PRIMARY KEY CHECK (code IN ('free', 'team', 'business')),
  name            text NOT NULL,
  -- Usage units a company may spend in a calendar month (UTC). Most tool calls cost 1.
  monthly_units   integer NOT NULL CHECK (monthly_units > 0),
  price_usd_cents integer NOT NULL CHECK (price_usd_cents >= 0),
  -- Higher is more. Background work stops if the company drops below the plan it started on.
  rank            smallint NOT NULL UNIQUE
);
INSERT INTO plans (code, name, monthly_units, price_usd_cents, rank) VALUES
  ('free',     'Free',     1000,   0,    0),
  ('team',     'Team',     10000,  1900, 1),
  ('business', 'Business', 100000, 7900, 2);
GRANT SELECT ON plans TO stockroom_app;

-- A company's current plan. No row means the default plan.
CREATE TABLE company_plans (
  org_id                 text PRIMARY KEY CHECK (length(org_id) BETWEEN 1 AND 64),
  plan                   text NOT NULL REFERENCES plans (code),
  status                 text NOT NULL CHECK (status IN ('active', 'canceled')),
  stripe_customer_id     text CHECK (length(stripe_customer_id) <= 255),
  stripe_subscription_id text UNIQUE CHECK (length(stripe_subscription_id) <= 255),
  -- The Stripe "created" time (seconds) of the last event applied, so an older event that arrives late changes nothing.
  last_event_at          bigint NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session we create, recorded against the company that asked for it.
-- The webhook finds the company here, never in the session's metadata.
CREATE TABLE checkout_sessions (
  session_id   text PRIMARY KEY CHECK (session_id ~ '^cs_test_[A-Za-z0-9_]{1,250}$'),
  org_id       text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  plan         text NOT NULL REFERENCES plans (code),
  created_by   text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 64),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX checkout_sessions_by_org ON checkout_sessions (org_id, created_at DESC);

-- Each Stripe event processed, by its ID, so a redelivery is recognised and changes nothing.
CREATE TABLE stripe_events (
  event_id    text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  type        text NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  created     bigint NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('applied', 'older_than_current')),
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE checkout_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_plans FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON checkout_sessions FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON stripe_events FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The webhook's one narrow lookup. With no company set, a transaction that sets
-- app.billing_lookup to one Checkout session ID (or one subscription ID) can
-- read exactly that row, to learn its company, and nothing else. Read only:
-- the change itself is made afterwards with the company set as usual.
CREATE POLICY billing_lookup ON checkout_sessions FOR SELECT TO PUBLIC
  USING (session_id = current_setting('app.billing_lookup', true));
CREATE POLICY billing_lookup ON company_plans FOR SELECT TO PUBLIC
  USING (stripe_subscription_id = current_setting('app.billing_lookup', true));

GRANT SELECT, INSERT, UPDATE ON company_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON checkout_sessions TO stockroom_app;
-- The event log is append-only for the connector.
GRANT SELECT, INSERT ON stripe_events TO stockroom_app;

-- Row-level security does not apply to TRUNCATE, so no role may use it on a company table, the owner included.
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON company_plans, checkout_sessions, stripe_events FROM CURRENT_USER;
