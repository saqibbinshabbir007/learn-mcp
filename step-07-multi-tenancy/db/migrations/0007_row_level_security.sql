-- 0007: row-level security on every business table.
--
-- The tools already filter by org_id. This makes Postgres enforce the same
-- boundary, so one missing WHERE clause cannot show one company another's rows.
--
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, so no role we connect as
--           skips them by accident (a superuser or BYPASSRLS role still does,
--           which is why stockroom_app has NOBYPASSRLS).
--   USING       which existing rows a query may see, update or delete.
--   WITH CHECK  which rows a query may write.
--
-- The company comes from app.tenant_id, set per transaction by forTenant()
-- with set_config('app.tenant_id', $1, true). current_setting(..., true)
-- returns NULL when nothing is set, and org_id = NULL is never true, so a query
-- with no company sees nothing and can write nothing: it fails closed.
--
-- The policy is for all roles (PUBLIC), not only the connector, so the owner's
-- scripts follow the same rule and must set the company too.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ]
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
