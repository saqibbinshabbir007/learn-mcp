import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/sales/db";
import { LIST_ORDERS_SQL } from "../../src/sales/orders";
import { tenantKey } from "../../src/tenant/context";
import { connect } from "../auth-flow";
import { call, confirmedCall, mcp, mcpRaw } from "../mcp-client";
import { dedicateCompany, seedDemoData, withAdmin, withEnterpriseOwner } from "../sales-db";
import { newPerson, setRole, type Person } from "./people";

// The cross-tenant suite. Two companies:
//   A, Alice's, on the shared tier (shared database, row-level security);
//   D, Dave's, on the dedicated tier (its own database, reached through its own Hyperdrive binding).
// Each test acts as one company and tries to reach the other. Every attempt must fail.

const DEDICATED_MARK = "[dedicated]";

let alice: Person;
let dave: Person;

const text = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.content?.[0]?.text ?? "";
const json = (reply: Awaited<ReturnType<typeof call>>) => JSON.stringify(reply.result ?? reply.error ?? {});

beforeAll(async () => {
  alice = await newPerson("Alice Ahmed");
  dave = await newPerson("Dave Durrani");
  await seedDemoData(alice.orgId);
  await dedicateCompany(dave.orgId);
  // Mark the dedicated company's data, so any of it showing up elsewhere is obvious.
  await withEnterpriseOwner(async (client) => {
    await client.query(`UPDATE customers SET name = name || ' ${DEDICATED_MARK}' WHERE org_id = $1`, [dave.orgId]);
    await client.query(`UPDATE products SET name = name || ' ${DEDICATED_MARK}' WHERE org_id = $1`, [dave.orgId]);
  });
});

describe("two companies on two tiers", () => {
  it("routes each company to its own database, and neither sees the other", async () => {
    const alices = await call(alice.token, "list_orders", { limit: 25 });
    const daves = await call(dave.token, "list_orders", { limit: 25 });
    expect(json(alices)).not.toContain(DEDICATED_MARK);
    const daveOrders = daves.result?.structuredContent?.orders as { customer: string }[];
    expect(daveOrders.length).toBe(25);
    expect(daveOrders.every((order) => order.customer.endsWith(DEDICATED_MARK))).toBe(true);
  });

  it("keeps the dedicated company's data out of the shared database entirely", async () => {
    const shared = await withAdmin(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [dave.orgId])).rows[0].n);
    const own = await withEnterpriseOwner(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [dave.orgId])).rows[0].n);
    expect(shared).toBe(0);
    expect(own).toBe(151);
  });

  it("writes a dedicated company's new order to its own database", async () => {
    const reply = await call(dave.token, "create_order", {
      customer_email: await withEnterpriseOwner(async (client) =>
        (await client.query("SELECT email FROM customers WHERE org_id = $1 ORDER BY name LIMIT 1", [dave.orgId])).rows[0].email,
      ),
      items: [{ product: `Sugar 5kg ${DEDICATED_MARK}`, quantity: 3 }],
    });
    expect(reply.result?.isError, text(reply)).toBeFalsy();
    const orderNo = reply.result?.structuredContent?.order_no as string;
    const where = async (run: typeof withAdmin) =>
      run(async (client) => (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_no = $2", [dave.orgId, orderNo])).rows[0].n);
    expect(await where(withEnterpriseOwner)).toBe(1);
    expect(await where(withAdmin)).toBe(0);
  });

  it("caches where each company lives under that company's own KV key", async () => {
    const cache = (env as unknown as Env).CACHE;
    expect(await cache.get(tenantKey({ orgId: dave.orgId }, "placement"), "json")).toEqual({ tier: "dedicated", binding: "HYPERDRIVE_TENANT_ENTERPRISE" });
    expect(await cache.get(tenantKey({ orgId: alice.orgId }, "placement"), "json")).toEqual({ tier: "shared", binding: null });
  });
});

describe("guessed IDs, keys and arguments", () => {
  it("answers a guessed order number from another company exactly like one that does not exist", async () => {
    const created = await call(dave.token, "list_orders", { limit: 1 });
    const daveNewest = (created.result?.structuredContent?.orders as { order_no: string }[])[0]!.order_no;
    expect(daveNewest).toBe("SO-0152"); // exists only in Dave's company
    const guessed = await call(alice.token, "get_order", { order_no: daveNewest });
    const missing = await call(alice.token, "get_order", { order_no: "SO-9999" });
    expect(guessed.result?.isError).toBe(true);
    expect(text(guessed).replace(daveNewest, "#")).toBe(text(missing).replace("SO-9999", "#"));
    expect(json(guessed)).not.toContain(DEDICATED_MARK);
    // Dave sees his own order.
    expect(text(await call(dave.token, "get_order", { order_no: daveNewest }))).toContain(DEDICATED_MARK);
  });

  it("keeps each company's settings under its own KV key, so one company's change never shows in another", async () => {
    const saved = await call(alice.token, "update_company_settings", { currency: "usd", sales_threshold: 250000 });
    expect(saved.result?.structuredContent?.settings).toEqual({ currency: "USD", fiscal_year_start_month: 7, sales_threshold: 250000, monthly_sales_threshold: 1000000 });

    const alices = await call(alice.token, "get_company_settings");
    const daves = await call(dave.token, "get_company_settings");
    expect(alices.result?.structuredContent?.settings).toMatchObject({ currency: "USD" });
    expect(daves.result?.structuredContent?.settings).toEqual({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 100000, monthly_sales_threshold: 1000000 });

    const cache = (env as unknown as Env).CACHE;
    const keys = (await cache.list({ prefix: "org:" })).keys.map((key) => key.name);
    expect(keys).toContain(`org:${alice.orgId}:settings`);
    expect(keys).toContain(`org:${dave.orgId}:settings`);
    expect(await cache.get(`org:${dave.orgId}:settings`, "json")).toMatchObject({ currency: "PKR" });
  });

  it("clears the settings cache on update, so the next read shows the change", async () => {
    await call(dave.token, "get_company_settings"); // fills the cache
    await call(dave.token, "update_company_settings", { fiscal_year_start_month: 1 });
    expect((await call(dave.token, "get_company_settings")).result?.structuredContent?.settings).toMatchObject({ fiscal_year_start_month: 1 });
    // And it was saved in Dave's own database, not the shared one.
    const own = await withEnterpriseOwner(async (client) => (await client.query("SELECT fiscal_year_start_month FROM company_settings WHERE org_id = $1", [dave.orgId])).rows);
    const shared = await withAdmin(async (client) => (await client.query("SELECT 1 FROM company_settings WHERE org_id = $1", [dave.orgId])).rows);
    expect(own).toEqual([{ fiscal_year_start_month: 1 }]);
    expect(shared).toEqual([]);
  });

  it("offers no tool input for a company or user, and ignores one smuggled in as an extra argument", async () => {
    const tools = (await mcp(alice.token, "tools/list")).result?.tools ?? [];
    for (const tool of tools) {
      const fields = Object.keys((tool as unknown as { inputSchema: { properties?: object } }).inputSchema.properties ?? {});
      expect(fields.filter((field) => /org|company|tenant|user/i.test(field)), tool.name).toEqual([]);
    }
    const smuggled = await mcp(alice.token, "tools/call", { name: "list_orders", arguments: { limit: 5, org_id: dave.orgId, orgId: dave.orgId } });
    expect(JSON.stringify(smuggled)).not.toContain(DEDICATED_MARK);
  });

  it("still blocks a query with its WHERE clause removed, on the shared and the dedicated database", async () => {
    const buggy = LIST_ORDERS_SQL.replace("WHERE o.org_id = $1", "WHERE $1::text IS NOT NULL");
    expect(buggy).not.toBe(LIST_ORDERS_SQL);
    const params = (orgId: string) => [orgId, null, null, null, null, null, null, 10_000];
    const run = (connectionString: string, orgId: string) =>
      forTenant({ connectionString, orgId }, async (db) => (await db.query<{ customer: string }>(buggy, params(orgId))).rows);

    // Alice's shared database also holds the demo company and others; Dave's holds the demo company too.
    const shared = await run((env as unknown as Env).HYPERDRIVE.connectionString, alice.orgId);
    const dedicated = await run((env as unknown as Env).HYPERDRIVE_TENANT_ENTERPRISE.connectionString, dave.orgId);
    expect(shared.length).toBe(151);
    expect(JSON.stringify(shared)).not.toContain(DEDICATED_MARK);
    expect(dedicated.length).toBe(152);
    expect(dedicated.every((row) => row.customer.endsWith(DEDICATED_MARK))).toBe(true);
  });

  it("will not let a user pick a company they do not belong to when connecting", async () => {
    const refused = await alice.browser.postJson("/api/auth/organization/set-active", { organizationId: dave.orgId });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    // Her connection still speaks for her own company only.
    expect(text(await call(alice.token, "who_am_i"))).toContain("admin of");
    expect(json(await call(alice.token, "list_orders", { limit: 1 }))).not.toContain(DEDICATED_MARK);
  });
});

describe("a company's people: invite, roles, removal", () => {
  let erin: Person;
  let erinInAlices: string;
  let invitationId: string;

  beforeAll(async () => {
    erin = await newPerson("Erin Siddiqui");
  });

  it("lets an admin invite someone and gives back a link, and refuses the same for a member", async () => {
    const invited = await call(alice.token, "invite_member", { email: erin.email.toUpperCase() });
    expect(invited.result?.isError, text(invited)).toBeFalsy();
    const link = invited.result?.structuredContent?.link as string;
    invitationId = new URL(link).searchParams.get("id")!;
    expect(invitationId).toBeTruthy();
    const again = await call(alice.token, "invite_member", { email: erin.email });
    expect(again.result?.structuredContent?.link).toBe(link);
  });

  it("accepts an invitation only for the signed-in user whose email it was sent to", async () => {
    const mallory = await newPerson("Mallory Mirza");
    const stolen = await mallory.browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(stolen.status).toBeGreaterThanOrEqual(400);

    const accepted = await erin.browser.postJson("/api/auth/organization/accept-invitation", { invitationId });
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    // Erin now has two companies: connecting asks which one, and she picks Alice's.
    const connection = await connect(erin.browser, erin.clientId, alice.orgId);
    expect(connection.pages).toContain("/select-company");
    erinInAlices = connection.accessToken;
  });

  it("shows a member in two companies both, marks the current one, and says how to switch", async () => {
    const reply = await call(erinInAlices, "list_my_companies");
    const companies = reply.result?.structuredContent?.companies as { role: string; current: boolean }[];
    expect(companies.length).toBe(2);
    expect(companies.filter((company) => company.current)).toEqual([expect.objectContaining({ role: "member" })]);
    expect(text(reply)).toContain("connect again");
    // Her own company's token still speaks for her own company.
    expect(text(await call(erin.token, "who_am_i"))).toContain("admin of");
  });

  it("lets a member read the company's data but refuses admin tools with a 403-style error", async () => {
    expect((await call(erinInAlices, "list_orders", { limit: 3 })).result?.structuredContent?.orders).toHaveLength(3);
    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: alice.email }],
      ["list_company_members", {}],
    ] as const) {
      const reply = await call(erinInAlices, tool, args);
      expect(reply.result?.isError, tool).toBe(true);
      expect(text(reply), tool).toMatch(/admins/);
    }
    expect((await call(alice.token, "get_company_settings")).result?.structuredContent?.settings).toMatchObject({ currency: "USD" });
  });

  it("applies a promotion and a demotion on the very next call, without a new token", async () => {
    await setRole(erin.email, alice.orgId, "admin");
    expect((await call(erinInAlices, "list_company_members")).result?.isError).toBeFalsy();
    await setRole(erin.email, alice.orgId, "member");
    const demoted = await call(erinInAlices, "update_company_settings", { currency: "EUR" });
    expect(demoted.result?.isError).toBe(true);
  });

  it("refuses to remove someone from another company, and an admin removing themselves", async () => {
    const other = await call(alice.token, "remove_member", { email: dave.email });
    const nobody = await call(alice.token, "remove_member", { email: "nobody@example.com" });
    expect(text(other).replace(dave.email.toLowerCase(), "#")).toBe(text(nobody).replace("nobody@example.com", "#"));
    expect(text(await call(alice.token, "remove_member", { email: alice.email }))).toContain("cannot remove yourself");
    expect((await call(dave.token, "who_am_i")).result?.isError).toBeFalsy();
  });

  it("cuts a removed member off on their next call, even with a token that has not expired", async () => {
    const removed = await confirmedCall(alice.token, "remove_member", { email: erin.email }, erin.email);
    expect(removed.result?.isError, text(removed)).toBeFalsy();
    const after = await mcpRaw(erinInAlices, "tools/call", { name: "list_orders", arguments: {} });
    expect(after.status).toBe(403);
    // Her own company is untouched.
    expect((await call(erin.token, "who_am_i")).result?.isError).toBeFalsy();
  });
});
