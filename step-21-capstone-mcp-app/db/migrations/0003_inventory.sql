-- Stockroom Inventory's business data, normalized to third normal form.
--
-- suppliers          who the company buys from
-- products           what it stocks, with its reorder rule
-- supplier_products  which supplier sells which product, at what cost (the many-to-many between them)
-- purchase_orders    an order to one supplier, and where it is in approval and delivery
-- purchase_order_lines  what was ordered, at the cost agreed when it was ordered
-- stock_movements    every change to stock, signed; stock on hand is their sum
--
-- Stock on hand is never stored: it is derived from the movements, so it can
-- never disagree with them (a stored copy would be a transitive dependency).
-- A line's unit_cost is stored because it is a fact of that order, not of the
-- product: the supplier's price may change later.
--
-- Every table carries org_id, every key starts with it, and every foreign key
-- includes it, so a row can only ever point at a row of the same company.

CREATE TABLE suppliers (
  org_id         text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  supplier_id    bigint GENERATED ALWAYS AS IDENTITY,
  name           text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email          text CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' AND length(email) <= 254),
  phone          text CHECK (length(phone) <= 40),
  lead_time_days integer NOT NULL DEFAULT 3 CHECK (lead_time_days BETWEEN 0 AND 120),
  -- Free text written by people (payment terms, delivery notes). Shown to the model as data only.
  terms          text CHECK (length(terms) <= 2000),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
CREATE UNIQUE INDEX suppliers_name ON suppliers (org_id, lower(name));

CREATE TABLE products (
  org_id                text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  product_id            bigint GENERATED ALWAYS AS IDENTITY,
  sku                   text NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9-]{1,31}$'),
  name                  text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit                  text NOT NULL DEFAULT 'each' CHECK (unit IN ('each', 'box', 'carton', 'bag', 'kg', 'litre', 'metre')),
  -- Reorder when stock on hand is at or below this, ordering this many.
  reorder_point         integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty           integer NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  preferred_supplier_id bigint,
  created_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

CREATE TABLE supplier_products (
  org_id       text NOT NULL,
  supplier_id  bigint NOT NULL,
  product_id   bigint NOT NULL,
  unit_cost    numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  supplier_sku text CHECK (length(supplier_sku) <= 40),
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE purchase_orders (
  org_id         text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  po_id          bigint GENERATED ALWAYS AS IDENTITY,
  supplier_id    bigint NOT NULL,
  status         text NOT NULL DEFAULT 'pending_approval'
                   CHECK (status IN ('pending_approval', 'approved', 'sent', 'received', 'rejected', 'cancelled', 'overdue')),
  -- What the approval Workflow is doing now, in words, for get_purchase_order.
  stage          text NOT NULL DEFAULT 'waiting for a manager to approve' CHECK (length(stage) <= 200),
  note           text CHECK (length(note) <= 1000),
  created_by     text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 64),
  approved_by    text CHECK (length(approved_by) <= 64),
  decision_note  text CHECK (length(decision_note) <= 500),
  reminders_sent integer NOT NULL DEFAULT 0 CHECK (reminders_sent >= 0),
  -- The approval Workflow instance for this order (purchase-order Workflow).
  run_id         uuid NOT NULL DEFAULT gen_random_uuid(),
  -- The draft or request that made this order, so a retried submit finds it instead of making another.
  client_ref     text CHECK (length(client_ref) <= 100),
  created_at     timestamptz NOT NULL DEFAULT now(),
  decided_at     timestamptz,
  sent_at        timestamptz,
  received_at    timestamptz,
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, client_ref),
  UNIQUE (run_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);
CREATE INDEX purchase_orders_open ON purchase_orders (org_id, status, created_at DESC);

CREATE TABLE purchase_order_lines (
  org_id       text NOT NULL,
  po_id        bigint NOT NULL,
  line_no      integer NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id   bigint NOT NULL,
  quantity     integer NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  unit_cost    numeric(12, 2) NOT NULL CHECK (unit_cost >= 0),
  received_qty integer NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE TABLE stock_movements (
  org_id      text NOT NULL CHECK (length(org_id) BETWEEN 1 AND 64),
  movement_id bigint GENERATED ALWAYS AS IDENTITY,
  product_id  bigint NOT NULL,
  -- Signed: receipts and returns add, issues and damage take away, a count adds the difference.
  quantity    integer NOT NULL CHECK (quantity <> 0 AND quantity BETWEEN -1000000 AND 1000000),
  kind        text NOT NULL CHECK (kind IN ('opening', 'receipt', 'issue', 'damage', 'return', 'count')),
  po_id       bigint,
  note        text CHECK (length(note) <= 500),
  created_by  text NOT NULL CHECK (length(created_by) BETWEEN 1 AND 64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  -- A receipt always belongs to a purchase order, and only a receipt does.
  CHECK ((kind = 'receipt') = (po_id IS NOT NULL))
);
CREATE INDEX stock_movements_product ON stock_movements (org_id, product_id, created_at DESC);
-- A purchase order's lines are received once: a retried receive finds them recorded.
CREATE UNIQUE INDEX stock_movements_receipt ON stock_movements (org_id, po_id, product_id) WHERE kind = 'receipt';

-- Stock on hand per product, from the movements. A plain view runs with the
-- caller's rights (security_invoker), so row-level security applies through it.
CREATE VIEW stock_on_hand WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, coalesce(sum(m.quantity), 0)::integer AS on_hand
  FROM products p
  LEFT JOIN stock_movements m ON m.org_id = p.org_id AND m.product_id = p.product_id
  GROUP BY p.org_id, p.product_id;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'supplier_products', 'purchase_orders', 'purchase_order_lines', 'stock_movements']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines TO stockroom_app;
-- The stock ledger is append-only for the connector: a mistake is corrected by another movement.
GRANT SELECT, INSERT ON stock_movements TO stockroom_app;
GRANT SELECT ON stock_on_hand TO stockroom_app;
REVOKE TRUNCATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines, stock_movements FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON suppliers, products, supplier_products, purchase_orders, purchase_order_lines, stock_movements FROM CURRENT_USER;
