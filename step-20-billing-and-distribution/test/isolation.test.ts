import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISONS } from "../src/sales/compare";
import { forTenant } from "../src/sales/db";
import * as ORDER_SQL from "../src/sales/orders";
import { QUESTIONS } from "../src/sales/questions";
import { testEmbedder, testVector, toSql } from "../src/search/embed";
import * as SEARCH_SQL from "../src/search/policies";
import { PLAYBOOK_SQL } from "../src/skills/playbook";
import { IMPORT_SQL } from "../src/imports/imports";
import { REPORT_SQL } from "../src/reports/reports";
import { PLACE_ORDER_SQL } from "../src/sales/place-order";
import { loadPolicySet } from "../scripts/lib/load-policies";
import { Browser, connect, registerClient, signUp } from "./auth-flow";
import { call } from "./mcp-client";
import { CANARY, inRolledBackTransaction, seedDemoData, seedOtherCompany, withAdmin, withApp } from "./sales-db";
import { BUSINESS_TABLES, tenantMatrix } from "./tenant-matrix";
import { EVENT_SQL } from "../src/events/events";
import { AUDIT_SQL } from "../src/security/audit";

// Tenant isolation, in four layers:
//   1. the roles and objects: no BYPASSRLS, no TRUNCATE, no SECURITY DEFINER, no unsafe views;
//   2. the data matrix, straight against the database, plus the two planted bugs it must catch;
//   3. the query check, which catches the bug the matrix cannot: a query with no org_id filter;
//   4. the data matrix through every tool, as a signed-in user.

const OWN = "org_matrix_own";
const OTHER = "org_matrix_other";
const hyperdrive = () => (env as unknown as Env).HYPERDRIVE.connectionString;

beforeAll(async () => {
  await seedDemoData(OWN);
  await seedOtherCompany(OTHER);
  // Policies too, so the matrix covers the passage tables.
  await withAdmin(async (client) => {
    await loadPolicySet(client, OWN, "standard", testEmbedder);
    await loadPolicySet(client, OTHER, "enterprise", testEmbedder);
    // And a playbook each, so the matrix covers company_playbooks.
    for (const [org, target] of [[OWN, 1000000], [OTHER, 2000000]] as const) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
      await client.query(
        "INSERT INTO company_playbooks (org_id, monthly_revenue_target, signoff_steps, updated_by) VALUES ($1, $2, $3, 'test') ON CONFLICT (org_id) DO NOTHING",
        [org, target, org === OTHER ? "Sign off with Bilal [other company]" : "Sign off with Sana"],
      );
      // And an import with one recorded row each, so the matrix covers imports and import_rows.
      const imported = await client.query<{ import_id: string }>(
        "INSERT INTO imports (org_id, started_by, total_rows) VALUES ($1, 'test', 1) RETURNING import_id::text AS import_id",
        [org],
      );
      await client.query("INSERT INTO import_rows (org_id, import_id, row_no, status, error) VALUES ($1, $2::uuid, 1, 'failed', $3)", [
        org,
        imported.rows[0]!.import_id,
        org === OTHER ? "Unknown product: [other company]" : "Unknown product: tea",
      ]);
      // And a sales report run, so the matrix covers sales_reports.
      await client.query("INSERT INTO sales_reports (org_id, run_id, requested_by, year, period_from, period_to, summary) VALUES ($1, gen_random_uuid(), 'test', 2026, '2026-01-01', '2026-12-31', $2::jsonb)", [
        org,
        JSON.stringify({ note: org === OTHER ? "[other company]" : "own" }),
      ]);
      // And an event and a webhook subscriber, so the matrix covers event_outbox and event_subscribers (step 15).
      await client.query(
        "INSERT INTO event_outbox (org_id, seq, dedupe_key, name, data, user_id, request_id) VALUES ($1, 1, 'order:matrix', 'order.created', $2::jsonb, 'test', 'test')",
        [org, JSON.stringify({ customer_name: org === OTHER ? "Bilal [other company]" : "Sana", total: 1 })],
      );
      await client.query(
        "INSERT INTO event_subscribers (org_id, sub_id, user_id, name, expires_at) VALUES ($1, $2, $3, 'order.created', now() + interval '1 day')",
        [org, org === OTHER ? "sub_0000000000000000000000aa" : "sub_0000000000000000000000bb", org === OTHER ? "user_other_company" : "user_own"],
      );
      // And an audit row, so the matrix covers audit_log (step 16).
      await client.query("INSERT INTO audit_log (org_id, user_id, tool, outcome, request_id) VALUES ($1, $2, 'list_orders', 'ok', 'matrix')", [
        org,
        org === OTHER ? "user_other_company" : "user_own",
      ]);
      // And a plan, a Checkout session and a Stripe event, so the matrix covers the billing tables (step 20).
      const tag = org === OTHER ? "other" : "own";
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

  it("forces row-level security, with one tenant policy, on every business table", async () => {
    const tables = await withAdmin(async (client) => {
      const { rows } = await client.query<{ name: string; enabled: boolean; forced: boolean; policies: number; check: string; using: string; others: string[] }>(`
        SELECT n.nspname || '.' || c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
               count(p.polname) FILTER (WHERE p.polname = 'tenant_isolation')::int AS policies,
               max(pg_get_expr(p.polwithcheck, p.polrelid)) FILTER (WHERE p.polname = 'tenant_isolation') AS check,
               max(pg_get_expr(p.polqual, p.polrelid)) FILTER (WHERE p.polname = 'tenant_isolation') AS using,
               coalesce(array_agg(p.polname::text || ':' || p.polcmd::text) FILTER (WHERE p.polname <> 'tenant_isolation'), '{}') AS others
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_policy p ON p.polrelid = c.oid
        -- plans (step 20) is the price list, the same for every company: it has no org_id and no company data.
        WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging') AND c.relname NOT IN ('schema_migrations', 'plans')
        GROUP BY 1, 2, 3 ORDER BY 1`);
      return rows;
    });
    expect(tables.length).toBe(24);
    for (const table of tables) {
      expect(table, table.name).toMatchObject({ enabled: true, forced: true, policies: 1 });
      expect(table.using, table.name).toContain("current_setting('app.tenant_id'::text, true)");
      expect(table.check, table.name).toBe(table.using);
      // The only other policy anywhere: the Stripe webhook's read-only lookup of one billing row (step 20).
      const allowed = ["public.checkout_sessions", "public.company_plans"].includes(table.name) ? ["billing_lookup:r"] : [];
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
    await expect(withApp((client) => client.query("TRUNCATE orders CASCADE"))).rejects.toThrow(/permission denied/);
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

  it("cannot change the schema or read the migration records as the connector role", async () => {
    await expect(withApp((client) => client.query("CREATE TABLE public.sneaky (id int)"))).rejects.toThrow(/permission denied/);
    await expect(withApp((client) => client.query("ALTER TABLE orders DISABLE ROW LEVEL SECURITY"))).rejects.toThrow(/must be owner/);
    await expect(withApp((client) => client.query("SELECT * FROM schema_migrations"))).rejects.toThrow(/permission denied/);
  });

  it("fails closed: with no company set, the connector sees no rows and can write none", async () => {
    const seen = await withApp(async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders")).rows[0]!.n);
    expect(seen).toBe(0);
    await expect(
      withApp((client) => client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Anything')", [OWN])),
    ).rejects.toThrow(/row-level security/);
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
      await client.query("ALTER POLICY tenant_isolation ON orders WITH CHECK (true)");
      return actAsApp(client, OWN, () => tenantMatrix(client, OWN, OTHER));
    });
    // The new row got past the policy and was stopped only by a key. Moving a
    // row is still refused: an UPDATE that reads columns in its WHERE also
    // checks the new row against the USING of the SELECT policy.
    expect(findings).toEqual([
      'orders: a row for another company got past row-level security (duplicate key value violates unique constraint "orders_pkey")',
    ]);
  });

  it("does not flag a policy with no WITH CHECK at all, because Postgres then checks new rows with USING", async () => {
    const findings = await inRolledBackTransaction(async (client) => {
      await client.query("DROP POLICY tenant_isolation ON orders");
      await client.query("CREATE POLICY tenant_isolation ON orders USING (org_id = current_setting('app.tenant_id', true))");
      return actAsApp(client, OWN, () => tenantMatrix(client, OWN, OTHER));
    });
    expect(findings).toEqual([]);
  });

  it("catches planted bug 2: a query outside forTenant, where no company is set", async () => {
    const findings = await inRolledBackTransaction((client) => actAsApp(client, null, () => tenantMatrix(client, OWN, OTHER)));
    expect(findings).toContain("orders: cannot see its own rows (was the company set for this query?)");
  });
});

// Every fixed query in src/sales, with the parameters a tool would send.
function toolQueries(ownEmail: string): { name: string; sql: string; params: unknown[] }[] {
  const queries = [
    ...Object.entries(QUESTIONS).map(([name, q]) => ({ name, sql: q.sql, params: [OWN, null, null, 50] })),
    ...Object.entries(COMPARISONS).flatMap(([name, c]) => [
      { name: `${name} (flat)`, sql: c.flatSql, params: [OWN] },
      { name: `${name} (normalized)`, sql: c.normalizedSql, params: [OWN] },
    ]),
    { name: "list_orders", sql: ORDER_SQL.LIST_ORDERS_SQL, params: [OWN, null, null, null, null, null, null, 1000] },
    { name: "sales totals", sql: ORDER_SQL.SALES_TOTALS_SQL, params: [OWN, null, null] },
    { name: "find customer (other company's email)", sql: ORDER_SQL.FIND_CUSTOMER_SQL, params: [OWN, `other-${ownEmail}`] },
    { name: "some customers", sql: ORDER_SQL.SOME_CUSTOMERS_SQL, params: [OWN] },
    { name: "find products (other company's names)", sql: ORDER_SQL.FIND_PRODUCTS_SQL, params: [OWN, [`basmati rice 5kg ${CANARY}`, "basmati rice 5kg"]] },
    { name: "some products", sql: ORDER_SQL.SOME_PRODUCTS_SQL, params: [OWN] },
    { name: "next order number", sql: ORDER_SQL.NEXT_ORDER_NO_SQL, params: [OWN] },
    { name: "search policies", sql: SEARCH_SQL.SEARCH_POLICIES_SQL, params: [OWN, toSql(testVector("discount approval credit returns")), 50] },
    { name: "read the playbook", sql: PLAYBOOK_SQL.SELECT_PLAYBOOK_SQL, params: [OWN] },
    { name: "search products", sql: SEARCH_SQL.SEARCH_PRODUCTS_SQL, params: [OWN, toSql(testVector("rice flour")), 50, "%rice%"] },
  ];
  return queries;
}

/**
 * The query check: runs a query as the owner, which bypasses row-level
 * security, and as the connector through forTenant. If the query filters by
 * org_id itself, both give the same rows; if it forgot, the owner's run shows
 * the other company's rows too.
 */
async function queryCheck(sql: string, params: unknown[]): Promise<{ bypass: unknown[]; tenant: unknown[] }> {
  const bypass = await withAdmin(async (client) => (await client.query(sql, params)).rows);
  const tenant = await forTenant({ connectionString: hyperdrive(), orgId: OWN }, async (db) => (await db.query(sql, params)).rows);
  return { bypass, tenant };
}

describe("the query check", () => {
  let ownEmail: string;
  beforeAll(async () => {
    ownEmail = await withAdmin(async (client) => (await client.query("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [OWN])).rows[0].email);
  });

  it("finds every tool query filtering by its company even without row-level security", { timeout: 60_000 }, async () => {
    for (const { name, sql, params } of toolQueries(ownEmail)) {
      const { bypass, tenant } = await queryCheck(sql, params);
      expect(bypass, name).toEqual(tenant);
    }
  });

  it("finds org_id = $1 in every fixed query that reads or writes a business table", () => {
    const sqls: [string, string][] = [
      ...Object.entries(QUESTIONS).map(([name, q]): [string, string] => [name, q.sql]),
      ...Object.entries(COMPARISONS).flatMap(([name, c]): [string, string][] => [[name, c.flatSql], [name, c.normalizedSql]]),
      ...Object.entries(ORDER_SQL).filter(([, v]) => typeof v === "string") as [string, string][],
      ...Object.entries(SEARCH_SQL).filter(([name, v]) => typeof v === "string" && name.endsWith("_SQL")) as [string, string][],
      ...Object.entries(PLAYBOOK_SQL),
      ...Object.entries(IMPORT_SQL),
      ...Object.entries(REPORT_SQL),
      ...Object.entries(PLACE_ORDER_SQL),
      ...Object.entries(EVENT_SQL),
      ...Object.entries(AUDIT_SQL),
    ];
    const tables = /\b(customers|categories|products|orders|order_items|flat_sales|policy_documents|policy_passages|company_playbooks|imports|import_rows|sales_reports)\b/;
    const unfiltered = sqls.filter(([, sql]) => {
      if (!tables.test(sql) || sql.includes("org_id = $1")) return false;
      // An INSERT whose first column is org_id, given $1.
      return !/INSERT INTO \w+ \(org_id,[^)]*\)\s*VALUES \(\$1,/.test(sql);
    });
    expect(unfiltered.map(([name]) => name)).toEqual([]);
  });

  it("catches planted bug 3, which the data matrix cannot: a tool query with no org_id in its WHERE clause", async () => {
    const buggy = ORDER_SQL.LIST_ORDERS_SQL.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL");
    expect(buggy).not.toBe(ORDER_SQL.LIST_ORDERS_SQL);
    const params = [OWN, null, null, null, null, null, null, 1000];

    // The matrix's view: through forTenant, row-level security still hides the other company, so nothing leaks.
    const { bypass, tenant } = await queryCheck(buggy, params);
    expect(tenant.length).toBe(151);
    expect(JSON.stringify(tenant)).not.toContain(CANARY);

    // The query check's view: without row-level security the same query returns both companies' orders.
    expect(bypass.length).toBeGreaterThan(tenant.length);
    expect(JSON.stringify(bypass)).toContain(CANARY);
  });
});

describe("the data matrix through every tool", () => {
  let token: string;
  let ownEmail: string;
  const otherOrg = "org_matrix_tools_other";

  beforeAll(async () => {
    const clientId = await registerClient();
    const browser = new Browser();
    const email = `matrix-${crypto.randomUUID()}@example.com`;
    await signUp(browser, "Hina Malik", email);
    token = (await connect(browser, clientId)).accessToken;
    const row = await env.DB.prepare(
      `SELECT m."organizationId" AS orgId FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?1`,
    )
      .bind(email)
      .first<{ orgId: string }>();
    await seedDemoData(row!.orgId);
    await seedOtherCompany(otherOrg);
    ownEmail = await withAdmin(async (client) => (await client.query("SELECT email FROM customers WHERE org_id = $1 LIMIT 1", [row!.orgId])).rows[0].email);
  });

  // Calls every read tool for both companies, so it needs more than the default 5 seconds on a busy machine.
  it("shows nothing of another company in any read tool's output", async () => {
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ...Object.keys(QUESTIONS).map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 50 }]),
      ...Object.keys(COMPARISONS).map((check): [string, Record<string, unknown>] => ["compare_designs", { check }]),
      ["get_sales_summary", { by: "month", limit: 24 }],
      ["get_sales_summary", { by: "product", limit: 24 }],
      ["get_sales_summary", { by: "customer", limit: 24 }],
    ];
    for (const [tool, args] of calls) {
      const reply = await call(token, tool, args);
      expect(reply.result?.isError, `${tool} ${JSON.stringify(args)}`).toBeFalsy();
      expect(JSON.stringify(reply.result), `${tool} ${JSON.stringify(args)}`).not.toContain(CANARY);
    }

    let cursor: string | undefined;
    let orders = 0;
    do {
      const reply = await call(token, "list_orders", { limit: 25, ...(cursor ? { cursor } : {}) });
      expect(JSON.stringify(reply.result)).not.toContain(CANARY);
      orders += (reply.result?.structuredContent?.orders as unknown[]).length;
      cursor = (reply.result?.structuredContent?.nextCursor as string | null) ?? undefined;
    } while (cursor);
    expect(orders).toBe(151);
  }, 30_000);

  it("gives the same not-found answer for another company's customer as for one that does not exist", async () => {
    const order = (email: string) =>
      call(token, "create_order", { customer_email: email, items: [{ product: "Basmati Rice 5kg", quantity: 1 }] });
    const theirs = await order(`other-${ownEmail}`);
    const nobody = await order("nobody@example.com");
    expect(theirs.result?.isError).toBe(true);
    expect(theirs.result?.content?.[0]?.text?.replace(`other-${ownEmail}`, "X")).toBe(nobody.result?.content?.[0]?.text?.replace("nobody@example.com", "X"));
    expect(JSON.stringify(theirs.result)).not.toContain(CANARY);
  });

  it("refuses another company's product name as not in the catalog", async () => {
    const reply = await call(token, "create_order", {
      customer_email: ownEmail,
      items: [{ product: `Basmati Rice 5kg ${CANARY}`, quantity: 1 }],
    });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toMatch(/^Not in the catalog: Basmati Rice 5kg \[other company\]\. Products: /);
    expect(reply.result?.content?.[0]?.text?.split("Products: ")[1]).not.toContain(CANARY);
  });
});

describe("the Stripe webhook's narrow lookup (step 20)", () => {
  it("shows one billing row for the ID it was given, and nothing else, with no company set", async () => {
    const findings = await withApp(async (client) => {
      await client.query("BEGIN READ ONLY");
      try {
        await client.query("SELECT set_config('app.billing_lookup', 'cs_test_matrix_own', true)");
        return {
          session: (await client.query("SELECT org_id FROM checkout_sessions")).rows,
          plans: (await client.query("SELECT org_id FROM company_plans")).rows,
          events: (await client.query("SELECT count(*)::int AS n FROM stripe_events")).rows[0].n,
          orders: (await client.query("SELECT count(*)::int AS n FROM orders")).rows[0].n,
        };
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(findings).toEqual({ session: [{ org_id: OWN }], plans: [], events: 0, orders: 0 });
  });

  it("cannot write through the lookup", async () => {
    const error = await withApp(async (client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.billing_lookup', 'sub_matrix_own', true)");
        const updated = await client.query("UPDATE company_plans SET plan = 'business' WHERE stripe_subscription_id = 'sub_matrix_own'");
        return updated.rowCount;
      } finally {
        await client.query("ROLLBACK");
      }
    });
    expect(error).toBe(0);
  });
});
