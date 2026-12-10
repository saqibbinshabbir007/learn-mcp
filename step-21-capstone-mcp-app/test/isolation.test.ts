import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, type Queryable } from "../src/db/client";
import * as inventory from "../src/inventory/inventory";
import * as orders from "../src/purchasing/orders";
import { call } from "./mcp-client";
import { CANARY, inRolledBackTransaction, seedDemoData, seedOtherCompany, withAdmin, withApp } from "./inventory-db";
import { BUSINESS_TABLES, tenantMatrix } from "./tenant-matrix";
import { newPerson, type Person } from "./tenancy/people";

// Tenant isolation for Stockroom Inventory, in four layers:
//   1. the roles and objects: no BYPASSRLS, no TRUNCATE, no SECURITY DEFINER, no unsafe views;
//   2. the data matrix, straight against the database, plus the two planted bugs it must catch;
//   3. the query check, which catches the bug the matrix cannot: a query with no org_id filter;
//   4. the data matrix through every tool, as a signed-in user.
//
// Two sample companies: OWN (Karachi) and OTHER (Lahore), with the same demo
// inventory, except that every product and supplier name of OTHER ends in CANARY.

const OWN = "org_matrix_own";
const OTHER = "org_matrix_other";
const hyperdrive = () => (env as unknown as Env).HYPERDRIVE.connectionString;

beforeAll(async () => {
  await seedDemoData(OWN);
  await seedOtherCompany(OTHER);
  // Settings, an audit row and billing rows too, so the matrix covers every table.
  await withAdmin(async (client) => {
    for (const org of [OWN, OTHER]) {
      const tag = org === OTHER ? "other" : "own";
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
      await client.query("INSERT INTO company_settings (org_id, currency, reminder_days, updated_by) VALUES ($1, 'PKR', 2, 'test')", [org]);
      await client.query("INSERT INTO audit_log (org_id, user_id, tool, outcome, request_id) VALUES ($1, $2, 'list_stock', 'ok', 'matrix')", [org, `user_${tag}`]);
      await client.query("INSERT INTO company_plans (org_id, plan, status, stripe_subscription_id) VALUES ($1, 'team', 'active', $2)", [org, `sub_matrix_${tag}`]);
      await client.query("INSERT INTO checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, 'team', 'test')", [`cs_test_matrix_${tag}`, org]);
      await client.query("INSERT INTO stripe_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, 'checkout.session.completed', 1, 'applied')", [`evt_matrix_${tag}`, org]);
      await client.query("COMMIT");
    }
  });
});

/** Acts as stockroom_app inside a rolled-back transaction, with the company set (or not). */
async function actAsApp<T>(client: Client, orgId: string | null, work: () => Promise<T>): Promise<T> {
  await client.query("SET LOCAL ROLE stockroom_app");
  if (orgId) await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  return work();
}

describe("roles and database objects", () => {
  it("gives the connector role no BYPASSRLS and no other power", async () => {
    const role = await withAdmin(async (client) =>
      (await client.query("SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = 'stockroom_app'")).rows[0],
    );
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
  });

  it("forces row-level security, with one tenant policy, on every table with company data", async () => {
    const tables = await withAdmin(async (client) => {
      const { rows } = await client.query<{ name: string; enabled: boolean; forced: boolean; policies: number; check: string; using: string; others: string[] }>(`
        SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
               count(p.polname) FILTER (WHERE p.polname = 'tenant_isolation')::int AS policies,
               max(pg_get_expr(p.polwithcheck, p.polrelid)) FILTER (WHERE p.polname = 'tenant_isolation') AS check,
               max(pg_get_expr(p.polqual, p.polrelid)) FILTER (WHERE p.polname = 'tenant_isolation') AS using,
               coalesce(array_agg(p.polname::text || ':' || p.polcmd::text) FILTER (WHERE p.polname <> 'tenant_isolation'), '{}') AS others
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_policy p ON p.polrelid = c.oid
        -- plans is the price list, the same for every company: it has no org_id and no company data.
        WHERE c.relkind = 'r' AND n.nspname = 'public' AND c.relname NOT IN ('schema_migrations', 'plans')
        GROUP BY 1, 2, 3 ORDER BY 1`);
      return rows;
    });
    expect(tables.map((t) => t.name).sort()).toEqual([...BUSINESS_TABLES, "tenants"].sort());
    for (const table of tables) {
      expect(table, table.name).toMatchObject({ enabled: true, forced: true, policies: 1 });
      expect(table.using, table.name).toContain("current_setting('app.tenant_id'::text, true)");
      expect(table.check, table.name).toBe(table.using);
      // The only other policy anywhere: the Stripe webhook's read-only lookup of one billing row.
      const allowed = ["checkout_sessions", "company_plans"].includes(table.name) ? ["billing_lookup:r"] : [];
      expect(table.others, table.name).toEqual(allowed);
    }
  });

  it("lets neither role TRUNCATE a business table, because row-level security does not apply to it", async () => {
    const rights = await withAdmin(async (client) => {
      const { rows } = await client.query<{ role: string; table: string; truncate: boolean }>(
        `SELECT r AS role, t AS table, has_table_privilege(r, t, 'TRUNCATE') AS truncate
         FROM unnest(ARRAY['stockroom_app', 'stockroom_owner']) AS r, unnest($1::text[]) AS t`,
        [BUSINESS_TABLES],
      );
      return rows.filter((row) => row.truncate);
    });
    expect(rights).toEqual([]);
    await expect(withApp((client) => client.query("TRUNCATE purchase_orders CASCADE"))).rejects.toThrow(/permission denied/);
  });

  it("keeps the stock ledger append-only for the connector: no UPDATE or DELETE of a movement", async () => {
    const rights = await withAdmin(async (client) =>
      (await client.query("SELECT has_table_privilege('stockroom_app', 'stock_movements', 'UPDATE') AS u, has_table_privilege('stockroom_app', 'stock_movements', 'DELETE') AS d")).rows[0],
    );
    expect(rights).toEqual({ u: false, d: false });
  });

  it("leaves the connector role no SECURITY DEFINER function, unsafe view or materialized view to read through", async () => {
    const gaps = await withAdmin(async (client) => {
      const functions = await client.query(`
        SELECT p.oid::regprocedure::text AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
          AND has_function_privilege('stockroom_app', p.oid, 'EXECUTE')`);
      const views = await client.query(`
        SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND has_table_privilege('stockroom_app', c.oid, 'SELECT')
          AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)))`);
      return [...functions.rows, ...views.rows];
    });
    expect(gaps).toEqual([]);
  });

  it("applies row-level security through the stock_on_hand view, which runs as the caller", async () => {
    const seen = await inRolledBackTransaction((client) =>
      actAsApp(client, OWN, async () => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM stock_on_hand WHERE org_id <> $1", [OWN])).rows[0]!.n),
    );
    expect(seen).toBe(0);
  });

  it("cannot change the schema or read the migration records as the connector role", async () => {
    await expect(withApp((client) => client.query("CREATE TABLE public.sneaky (id int)"))).rejects.toThrow(/permission denied/);
    await expect(withApp((client) => client.query("ALTER TABLE products DISABLE ROW LEVEL SECURITY"))).rejects.toThrow(/must be owner/);
    await expect(withApp((client) => client.query("SELECT * FROM schema_migrations"))).rejects.toThrow(/permission denied/);
  });

  it("fails closed: with no company set, the connector sees no rows and can write none", async () => {
    const seen = await withApp(async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM products")).rows[0]!.n);
    expect(seen).toBe(0);
    await expect(withApp((client) => client.query("INSERT INTO suppliers (org_id, name) VALUES ($1, 'Anything')", [OWN]))).rejects.toThrow(/row-level security/);
  });
});

describe("the data matrix", () => {
  it("finds nothing of another company, for every table and every kind of access", async () => {
    const findings = await inRolledBackTransaction((client) => actAsApp(client, OWN, () => tenantMatrix(client, OWN, OTHER)));
    expect(findings).toEqual([]);
  });

  it("holds through forTenant and Hyperdrive, the way the tools reach the database", async () => {
    const counts = await forTenant({ connectionString: hyperdrive(), orgId: OWN }, async (db) => {
      const result: Record<string, number> = {};
      for (const table of BUSINESS_TABLES) {
        result[table] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id <> $1`, [OWN])).rows[0]!.n;
      }
      return result;
    });
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });

  it("catches planted bug 1: a policy whose WITH CHECK is true", async () => {
    const findings = await inRolledBackTransaction(async (client) => {
      await client.query("ALTER POLICY tenant_isolation ON suppliers WITH CHECK (true)");
      return actAsApp(client, OWN, () => tenantMatrix(client, OWN, OTHER));
    });
    // The new row for the other company got past the policy and was written.
    expect(findings).toEqual(["suppliers: a row for another company got past row-level security (it was written)"]);
  });

  it("catches planted bug 2: a query outside forTenant, where no company is set", async () => {
    const findings = await inRolledBackTransaction((client) => actAsApp(client, null, () => tenantMatrix(client, OWN, OTHER)));
    expect(findings).toContain("products: cannot see its own rows (was the company set for this query?)");
  });
});

/**
 * The query check: runs a data function as the owner, which bypasses
 * row-level security, and as the connector through forTenant. If every query
 * inside filters by org_id itself, both give the same answer; if one forgot,
 * the owner's run shows the other company's rows too.
 */
async function queryCheck<T>(work: (q: Queryable) => Promise<T>): Promise<{ bypass: T; tenant: T }> {
  const bypass = await withAdmin((client) => work(client as unknown as Queryable));
  const tenant = await forTenant({ connectionString: hyperdrive(), orgId: OWN }, work);
  return { bypass, tenant };
}

describe("the query check", () => {
  it("finds every inventory and purchasing read filtering by its company even without row-level security", { timeout: 60_000 }, async () => {
    const poIds = (await withAdmin(async (c) => (await c.query<{ id: string }>("SELECT po_id::text AS id FROM purchase_orders WHERE org_id = $1", [OWN])).rows)).map((r) => r.id);
    const reads: [string, (q: Queryable) => Promise<unknown>][] = [
      ["list stock (all)", (q) => inventory.listStock(q, OWN, { filter: "all", limit: 100 })],
      ["list stock (low)", (q) => inventory.listStock(q, OWN, { filter: "low" })],
      ["list stock (search)", (q) => inventory.listStock(q, OWN, { filter: "all", search: "box" })],
      ["list stock (supplier)", (q) => inventory.listStock(q, OWN, { filter: "all", supplier: "Mehran" })],
      ["get product", (q) => inventory.getProduct(q, OWN, "BOX-S")],
      ["list suppliers", (q) => inventory.listSuppliers(q, OWN)],
      ["get supplier (part of the name)", (q) => inventory.getSupplier(q, OWN, "Mehran")],
      ["suggest reorders", (q) => inventory.suggestReorders(q, OWN)],
      ["dashboard", (q) => inventory.inventoryKpis(q, OWN)],
      ["list orders", (q) => orders.listPurchaseOrders(q, OWN, "all")],
      ...poIds.map((id): [string, (q: Queryable) => Promise<unknown>] => [`get order ${id}`, (q) => orders.getPurchaseOrder(q, OWN, id)]),
    ];
    for (const [name, work] of reads) {
      const { bypass, tenant } = await queryCheck(work);
      expect(bypass, name).toEqual(tenant);
      expect(JSON.stringify(tenant), name).not.toContain(CANARY);
    }
  });

  it("finds org_id = $1 in every query in the data modules that names a business table", () => {
    const sources = import.meta.glob(["../src/inventory/inventory.ts", "../src/purchasing/*.ts", "../src/company/settings.ts", "../src/security/audit.ts"], {
      query: "?raw",
      import: "default",
      eager: true,
    }) as Record<string, string>;
    const tables = /\b(suppliers|products|supplier_products|purchase_orders|purchase_order_lines|stock_movements|stock_on_hand|company_settings|audit_log)\b/;
    const unfiltered: string[] = [];
    for (const [file, source] of Object.entries(sources)) {
      for (const match of source.matchAll(/(["`])\s*(SELECT|INSERT|UPDATE|DELETE|WITH)\b[\s\S]*?\1/g)) {
        const sql = match[0];
        if (!tables.test(sql) || sql.includes("org_id = $1")) continue;
        // An INSERT whose first column is org_id, given $1.
        if (/INSERT INTO \w+ \(org_id,[^)]*\)\s*VALUES \(\$1,/.test(sql)) continue;
        unfiltered.push(`${file}: ${sql.slice(0, 80)}`);
      }
    }
    expect(unfiltered).toEqual([]);
  });

  it("catches planted bug 3, which the data matrix cannot: a query with no org_id in its WHERE clause", async () => {
    const buggy = (q: Queryable) => q.query<{ name: string }>("SELECT name FROM products WHERE $1::text IS NOT NULL ORDER BY name", [OWN]).then((r) => r.rows);
    const { bypass, tenant } = await queryCheck(buggy);
    // Through forTenant, row-level security still hides the other company, so nothing leaks...
    expect(JSON.stringify(tenant)).not.toContain(CANARY);
    // ...but without it the same query returns both companies' products: the check flags the query.
    expect(bypass.length).toBeGreaterThan(tenant.length);
    expect(JSON.stringify(bypass)).toContain(CANARY);
  });
});

describe("the data matrix through every tool", () => {
  let person: Person;
  const otherOrg = "org_matrix_tools_other";
  let otherPo: string;

  beforeAll(async () => {
    person = await newPerson("Hina Malik");
    await seedDemoData(person.orgId);
    await seedOtherCompany(otherOrg);
    otherPo = await withAdmin(async (c) => (await c.query<{ id: string }>("SELECT po_id::text AS id FROM purchase_orders WHERE org_id = $1 ORDER BY po_id DESC LIMIT 1", [otherOrg])).rows[0]!.id);
  });

  // Calls every read tool for both companies, so it needs more than the default 5 seconds on a busy machine.
  it("shows nothing of another company in any read tool's output", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["list_stock", {}],
      ["list_stock", { filter: "low" }],
      ["list_stock", { search: "other company" }],
      ["get_product", { sku: "BOX-S" }],
      ["list_suppliers", {}],
      ["get_supplier", { supplier: "Mehran" }],
      ["get_inventory_kpis", {}],
      ["open_reorder_form", {}],
      ["list_purchase_orders", { status: "all" }],
    ];
    for (const [tool, args] of calls) {
      const reply = await call(person.token, tool, args);
      expect(reply.result?.isError, `${tool} ${JSON.stringify(args)}`).toBeFalsy();
      expect(JSON.stringify(reply.result), `${tool} ${JSON.stringify(args)}`).not.toContain(CANARY);
    }
    // Paging through every product: twelve of its own, never more.
    let cursor: string | undefined;
    let rows = 0;
    do {
      const reply = await call(person.token, "list_stock", cursor ? { cursor } : {});
      expect(JSON.stringify(reply.result)).not.toContain(CANARY);
      rows += (reply.result?.structuredContent?.rows as unknown[]).length;
      cursor = (reply.result?.structuredContent?.next_cursor as string | null) ?? undefined;
    } while (cursor);
    expect(rows).toBe(12);
  }, 30_000);

  it("answers a guessed purchase order number from another company exactly like one that does not exist", async () => {
    const theirs = await call(person.token, "get_purchase_order", { po: `PO-${otherPo}` });
    const nobody = await call(person.token, "get_purchase_order", { po: "PO-99999999" });
    expect(theirs.result?.isError).toBe(true);
    const text = (r: typeof theirs, id: string) => r.result?.content?.[0]?.text?.replace(/PO-0*\d+/, "#").replace(id, "#");
    expect(text(theirs, otherPo)).toBe(text(nobody, "99999999"));
    for (const tool of ["approve_purchase_order", "receive_purchase_order"]) {
      const reply = await call(person.token, tool, { po: `PO-${otherPo}`, decision: "approve" });
      expect(reply.result?.isError, tool).toBe(true);
      expect(JSON.stringify(reply.result), tool).not.toContain(CANARY);
    }
    // And the other company's order is untouched.
    const status = await withAdmin(async (c) => (await c.query("SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2", [otherOrg, otherPo])).rows[0].status);
    expect(status).toBe("sent");
  });

  it("refuses another company's supplier as unknown, and never prices an order from its catalog", async () => {
    const reply = await call(person.token, "create_purchase_order", { supplier: `Mehran Packaging ${CANARY}`, items: [{ sku: "BOX-S", quantity: 1 }] });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/^No supplier called/);
  });

  it("records a stock movement only against the caller's own product with that SKU", async () => {
    const before = await withAdmin(async (c) =>
      (await c.query<{ org_id: string; n: number }>("SELECT org_id, count(*)::int AS n FROM stock_movements WHERE org_id = ANY($1) GROUP BY org_id ORDER BY org_id", [[person.orgId, otherOrg]])).rows,
    );
    const reply = await call(person.token, "record_stock_movement", { sku: "BOX-S", kind: "issue", quantity: 1 });
    expect(reply.result?.isError).toBeFalsy();
    const after = await withAdmin(async (c) =>
      (await c.query<{ org_id: string; n: number }>("SELECT org_id, count(*)::int AS n FROM stock_movements WHERE org_id = ANY($1) GROUP BY org_id ORDER BY org_id", [[person.orgId, otherOrg]])).rows,
    );
    const count = (rows: { org_id: string; n: number }[], org: string) => rows.find((r) => r.org_id === org)!.n;
    expect(count(after, person.orgId)).toBe(count(before, person.orgId) + 1);
    expect(count(after, otherOrg)).toBe(count(before, otherOrg));
  });
});

describe("the Stripe webhook's narrow lookup", () => {
  it("shows one billing row for the ID it was given, and nothing else, with no company set", async () => {
    const findings = await withApp(async (client) => {
      await client.query("BEGIN READ ONLY");
      try {
        await client.query("SELECT set_config('app.billing_lookup', 'cs_test_matrix_own', true)");
        return {
          session: (await client.query("SELECT org_id FROM checkout_sessions")).rows,
          plans: (await client.query("SELECT org_id FROM company_plans")).rows,
          events: (await client.query("SELECT count(*)::int AS n FROM stripe_events")).rows[0].n,
          products: (await client.query("SELECT count(*)::int AS n FROM products")).rows[0].n,
        };
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(findings).toEqual({ session: [{ org_id: OWN }], plans: [], events: 0, products: 0 });
  });

  it("cannot write through the lookup", async () => {
    const updated = await withApp(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.billing_lookup', 'sub_matrix_own', true)");
        return (await client.query("UPDATE company_plans SET plan = 'business' WHERE stripe_subscription_id = 'sub_matrix_own'")).rowCount;
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(updated).toBe(0);
  });
});
