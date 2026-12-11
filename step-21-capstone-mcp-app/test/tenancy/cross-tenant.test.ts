import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantKey } from "../../src/tenant/context";
import { connect } from "../auth-flow";
import { call, confirmedCall, mcp, mcpRaw } from "../mcp-client";
import { CANARY, seedDemoData, seedOtherCompany, withAdmin } from "../inventory-db";
import { newPerson, setRole, type Person } from "./people";

// The cross-tenant suite. Two sample companies, both on the shared database
// with row-level security (the enterprise tier was not chosen for this product):
//   A, Alice's Karachi stockroom;
//   L, Dave's Lahore stockroom, whose product and supplier names all end in CANARY.
// Each test acts as one company and tries to reach the other. Every attempt must fail.

let alice: Person;
let dave: Person;

const text = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.content?.[0]?.text ?? "";
const json = (reply: Awaited<ReturnType<typeof call>>) => JSON.stringify(reply.result ?? reply.error ?? {});

beforeAll(async () => {
  alice = await newPerson("Alice Ahmed");
  dave = await newPerson("Dave Durrani");
  await seedDemoData(alice.orgId);
  await seedOtherCompany(dave.orgId);
});

describe("two companies", () => {
  it("shows each company only its own stock, though both use the same SKUs", async () => {
    const alices = await call(alice.token, "list_stock", {});
    const daves = await call(dave.token, "list_stock", {});
    expect(json(alices)).not.toContain(CANARY);
    const daveRows = daves.result?.structuredContent?.rows as { name: string }[];
    expect(daveRows.length).toBe(12);
    expect(daveRows.every((row) => row.name.endsWith(CANARY))).toBe(true);
  });

  it("writes a stock movement and a purchase order to the caller's company only", async () => {
    await call(dave.token, "record_stock_movement", { sku: "GLOVE-L", kind: "issue", quantity: 2, note: "Dave's issue" });
    const made = await call(dave.token, "create_purchase_order", { supplier: "Indus", items: [{ sku: "GLOVE-L", quantity: 10 }] });
    expect(made.result?.isError, text(made)).toBeFalsy();
    const where = async (org: string) =>
      withAdmin(async (c) => (await c.query("SELECT (SELECT count(*) FROM stock_movements WHERE org_id = $1 AND note = 'Dave''s issue')::int AS m, (SELECT count(*) FROM purchase_orders WHERE org_id = $1 AND status = 'pending_approval')::int AS p", [org])).rows[0]);
    expect(await where(dave.orgId)).toEqual({ m: 1, p: 1 });
    expect(await where(alice.orgId)).toEqual({ m: 0, p: 0 });
  });

  it("caches where each company lives under that company's own KV key", async () => {
    const cache = (env as unknown as Env).CACHE;
    expect(await cache.get(tenantKey({ orgId: dave.orgId }, "placement"), "json")).toEqual({ tier: "shared", binding: null });
    expect(await cache.get(tenantKey({ orgId: alice.orgId }, "placement"), "json")).toEqual({ tier: "shared", binding: null });
  });
});

describe("guessed IDs, keys and arguments", () => {
  it("answers a guessed purchase order number from another company exactly like one that does not exist", async () => {
    const daves = await call(dave.token, "list_purchase_orders", { status: "pending_approval" });
    const daveNewest = (daves.result?.structuredContent?.orders as { po_no: string }[])[0]!.po_no;
    const guessed = await call(alice.token, "get_purchase_order", { po: daveNewest });
    const missing = await call(alice.token, "get_purchase_order", { po: "PO-99999" });
    expect(guessed.result?.isError).toBe(true);
    expect(text(guessed).replace(daveNewest, "#")).toBe(text(missing).replace("PO-99999", "#"));
    expect(json(guessed)).not.toContain(CANARY);
    // Alice cannot approve it either, and Dave sees his own order.
    expect((await call(alice.token, "approve_purchase_order", { po: daveNewest, decision: "approve" })).result?.isError).toBe(true);
    expect(text(await call(dave.token, "get_purchase_order", { po: daveNewest }))).toContain(CANARY);
  });

  it("keeps each company's settings under its own KV key, so one company's change never shows in another", async () => {
    const saved = await call(alice.token, "update_company_settings", { currency: "usd", reminder_days: 3 });
    expect(saved.result?.structuredContent?.settings).toEqual({ currency: "USD", reminder_days: 3 });

    const alices = await call(alice.token, "get_company_settings");
    const daves = await call(dave.token, "get_company_settings");
    expect(alices.result?.structuredContent?.settings).toMatchObject({ currency: "USD" });
    expect(daves.result?.structuredContent?.settings).toEqual({ currency: "PKR", reminder_days: 2 });

    const cache = (env as unknown as Env).CACHE;
    const keys = (await cache.list({ prefix: "org:" })).keys.map((key) => key.name);
    expect(keys).toContain(`org:${alice.orgId}:settings`);
    expect(keys).toContain(`org:${dave.orgId}:settings`);
    expect(await cache.get(`org:${dave.orgId}:settings`, "json")).toMatchObject({ currency: "PKR" });
    // And every screen of Alice's now shows her currency.
    expect((await call(alice.token, "list_stock", {})).result?.structuredContent?.currency).toBe("USD");
  });

  it("clears the settings cache on update, so the next read shows the change", async () => {
    await call(dave.token, "get_company_settings"); // fills the cache
    const changed = await call(dave.token, "update_company_settings", { reminder_days: 5 });
    // The reply names the old value, so the model does not have to guess what changed.
    expect(text(changed)).toContain("delivery reminders every 5 days (was 2)");
    expect(text(changed)).toContain("Currency PKR (unchanged)");
    expect((await call(dave.token, "get_company_settings")).result?.structuredContent?.settings).toMatchObject({ reminder_days: 5 });
    const again = await call(dave.token, "update_company_settings", { reminder_days: 5 });
    expect(text(again)).toContain("delivery reminders every 5 days (unchanged)");
  });

  it("offers no tool input for a company or user, and ignores one smuggled in as an extra argument", async () => {
    const tools = (await mcp(alice.token, "tools/list")).result?.tools ?? [];
    for (const tool of tools) {
      const fields = Object.keys((tool as unknown as { inputSchema: { properties?: object } }).inputSchema.properties ?? {});
      expect(fields.filter((field) => /org|company|tenant|user/i.test(field)), tool.name).toEqual([]);
    }
    const smuggled = await mcp(alice.token, "tools/call", { name: "list_stock", arguments: { org_id: dave.orgId, orgId: dave.orgId } });
    expect(JSON.stringify(smuggled)).not.toContain(CANARY);
  });

  it("will not let a user pick a company they do not belong to when connecting", async () => {
    const refused = await alice.browser.postJson("/api/auth/organization/set-active", { organizationId: dave.orgId });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    // Her connection still speaks for her own company only.
    expect(text(await call(alice.token, "who_am_i"))).toContain("admin of");
    expect(json(await call(alice.token, "list_stock", {}))).not.toContain(CANARY);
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

  it("lets staff read stock and record movements, but refuses manager tools with a 403-style error", async () => {
    expect((await call(erinInAlices, "list_stock", {})).result?.structuredContent?.rows).toHaveLength(12);
    expect((await call(erinInAlices, "record_stock_movement", { sku: "BOX-L", kind: "issue", quantity: 1 })).result?.isError).toBeFalsy();
    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "someone@example.com" }],
      ["remove_member", { email: alice.email }],
      ["list_company_members", {}],
      ["add_supplier", { name: "Staff Supplies" }],
      ["set_reorder_rule", { sku: "TAPE-48", reorder_point: 1 }],
      ["approve_purchase_order", { po: "PO-1", decision: "approve" }],
    ] as const) {
      const reply = await call(erinInAlices, tool, args);
      expect(reply.result?.isError, tool).toBe(true);
      expect(text(reply), tool).toMatch(/managers|admins/);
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
    const after = await mcpRaw(erinInAlices, "tools/call", { name: "list_stock", arguments: {} });
    expect(after.status).toBe(403);
    // Her own company is untouched.
    expect((await call(erin.token, "who_am_i")).result?.isError).toBeFalsy();
  });
});
