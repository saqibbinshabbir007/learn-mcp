-- Step 11: an order created from a draft remembers the draft's ID, so
-- submitting the same draft twice (a retry after a lost reply) finds the
-- first order instead of creating a second one.
ALTER TABLE orders ADD COLUMN client_ref text CHECK (client_ref IS NULL OR length(client_ref) BETWEEN 1 AND 64);
-- Unique per company; NULLs (orders not made from a draft) do not clash.
CREATE UNIQUE INDEX orders_client_ref_key ON orders (org_id, client_ref);
