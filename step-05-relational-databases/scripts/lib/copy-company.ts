// Copies one company's sales data into another company, keeping the same IDs.
// Used by scripts/seed-company.ts (the demo data into your own company) and by
// the tests. It has no imports, so it runs in Node and in the Workers runtime.
//
// Every key includes org_id, so the copied rows can reuse the source IDs
// without touching the source company's rows.

export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<{ rowCount: number | null }>;
}

const STATEMENTS = [
  `INSERT INTO categories (org_id, category_id, name)
   SELECT $2, category_id, name FROM categories WHERE org_id = $1`,
  `INSERT INTO products (org_id, product_id, category_id, name, list_price)
   SELECT $2, product_id, category_id, name, list_price FROM products WHERE org_id = $1`,
  `INSERT INTO customers (org_id, customer_id, name, email, city)
   SELECT $2, customer_id, name, email, city FROM customers WHERE org_id = $1`,
  `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
   SELECT $2, order_id, order_no, customer_id, order_date FROM orders WHERE org_id = $1`,
  `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
   SELECT $2, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1`,
  `INSERT INTO staging.flat_sales
     (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
      product_name, product_category, unit_price, quantity)
   SELECT $2, row_no, order_no, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity
   FROM staging.flat_sales WHERE org_id = $1`,
];

/** Runs inside one transaction: the target gets all the rows or none. Refuses a target that has data. */
export async function copyCompany(db: SqlRunner, fromOrgId: string, toOrgId: string): Promise<number> {
  if (!fromOrgId || !toOrgId || fromOrgId === toOrgId) throw new Error("Give two different company IDs.");
  await db.query("BEGIN");
  try {
    const existing = await db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [toOrgId]);
    if (existing.rowCount) throw new Error(`Company ${toOrgId} already has sales data; nothing was copied.`);
    let rows = 0;
    for (const sql of STATEMENTS) rows += (await db.query(sql, [fromOrgId, toOrgId])).rowCount ?? 0;
    await db.query("COMMIT");
    return rows;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

export const DEMO_ORG_ID = "org_demo_stockroom";
