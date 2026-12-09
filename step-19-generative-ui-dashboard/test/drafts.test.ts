import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { userStateFor } from "../src/state/stub";
import { DRAFT_IDLE_MS, WRITE_LIMIT, type Draft, type UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant/context";
import { call, confirmedCall } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// Step 11: draft orders and the write rate limit live in one UserState Durable
// Object per user in a company. Each test that counts writes uses its own
// person, so one test's calls never use up another's limit.

const namespace = () => (env as unknown as Env).USER_STATE;
const stubOf = (p: PersonWithUser) => userStateFor(namespace(), { orgId: p.orgId, userId: p.userId });

type PersonWithUser = Person & { userId: string };
async function seededPerson(name: string): Promise<PersonWithUser> {
  const person = await newPerson(name);
  await seedDemoData(person.orgId);
  const row = await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(person.email).first<{ id: string }>();
  return { ...person, userId: row!.id };
}

let customer: string;
let sana: PersonWithUser;

beforeAll(async () => {
  sana = await seededPerson("Sana Saeed");
  customer = await withAdmin(async (client) =>
    (await client.query("SELECT email FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'", [sana.orgId])).rows[0].email,
  );
});

const draftOf = (reply: Awaited<ReturnType<typeof call>>) => reply.result?.structuredContent?.draft as Draft | null;

describe("the UserState object's name", () => {
  it("comes from the verified company and user, so one user ID in two companies gets two objects", async () => {
    const a = { orgId: "org_draft_a", userId: "user_same" };
    const b = { orgId: "org_draft_b", userId: "user_same" };
    expect(tenantObjectName(a)).toBe("org:org_draft_a:user:user_same");
    expect(namespace().idFromName(tenantObjectName(a)).toString()).not.toBe(namespace().idFromName(tenantObjectName(b)).toString());

    await userStateFor(namespace(), a).addToDraft({ items: [{ product: "Basmati Rice 5kg", quantity: 3 }] });
    expect(await userStateFor(namespace(), b).viewDraft()).toBeNull();
    expect((await userStateFor(namespace(), a).viewDraft())?.items).toEqual([{ product: "Basmati Rice 5kg", quantity: 3 }]);
  });

  it("refuses a name part that could make two names look alike", () => {
    expect(() => tenantObjectName({ orgId: "a:user:b", userId: "c" })).toThrow();
  });

  it("is never taken from tool input: no draft tool accepts a company or user", async () => {
    const reply = await call(sana.token, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }], userId: "someone-else", orgId: "other" });
    // Unknown keys are dropped by the schema; the draft is still the caller's own.
    expect(reply.result?.isError).toBeFalsy();
    expect((await stubOf(sana).viewDraft())?.items.some((l) => l.product === "Cooking Oil 5L")).toBe(true);
    await confirmedCall(sana.token, "clear_draft", {}, "CLEAR");
  });
});

describe("draft order tools", () => {
  it("builds a draft over several calls, then submits it as one order and clears the draft", async () => {
    await confirmedCall(sana.token, "clear_draft", {}, "CLEAR");
    await call(sana.token, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", quantity: 2 }] });
    await call(sana.token, "add_to_draft", { items: [{ product: "basmati rice 5kg", quantity: 3 }, { product: "Cooking Oil 5L", quantity: 1 }] });
    const added = await call(sana.token, "add_to_draft", { items: [], customer_email: customer });
    expect(draftOf(added)?.items).toEqual([
      { product: "Basmati Rice 5kg", quantity: 5 },
      { product: "Cooking Oil 5L", quantity: 1 },
    ]);
    expect(draftOf(await call(sana.token, "view_draft"))?.customer_email).toBe(customer);

    const submitted = await call(sana.token, "submit_draft");
    expect(submitted.result?.isError).toBeFalsy();
    const order = submitted.result?.structuredContent as { order_no: string; customer: string; items: { quantity: number }[] };
    expect(order.customer).toBe("Karachi Foods");
    expect(order.items.map((l) => l.quantity).sort()).toEqual([1, 5]);
    expect(draftOf(await call(sana.token, "view_draft"))).toBeNull();

    const saved = await call(sana.token, "get_order", { order_no: order.order_no });
    expect(saved.result?.isError).toBeFalsy();
  });

  it("keeps the draft when a product is wrong, and says which", async () => {
    await call(sana.token, "add_to_draft", { items: [{ product: "Moon Cheese", quantity: 1 }], customer_email: customer });
    const reply = await call(sana.token, "submit_draft");
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("Not in the catalog: Moon Cheese");
    expect(draftOf(await call(sana.token, "view_draft"))?.items[0]?.product).toBe("Moon Cheese");
    await confirmedCall(sana.token, "clear_draft", {}, "CLEAR");
  });

  it("asks for a customer before submitting", async () => {
    await call(sana.token, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const reply = await call(sana.token, "submit_draft");
    expect(reply.result?.content?.[0]?.text).toContain("no customer yet");
    await confirmedCall(sana.token, "clear_draft", {}, "CLEAR");
  });

  it("never orders a draft twice, even if the draft was not cleared after the order was saved", async () => {
    const added = await call(sana.token, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 4 }], customer_email: customer });
    const draft = draftOf(added)!;
    const first = await call(sana.token, "submit_draft");
    const orderNo = first.result?.structuredContent?.order_no as string;

    // The reply was lost before the draft was cleared: put the same draft back and retry.
    await runInDurableObject(stubOf(sana), async (_instance: UserState, state) => {
      await state.storage.put("draft", draft);
    });
    const retry = await call(sana.token, "submit_draft");
    expect(retry.result?.structuredContent?.order_no).toBe(orderNo);
    expect(retry.result?.structuredContent?.already_placed).toBe(true);
    expect(retry.result?.content?.[0]?.text).toContain("no second order");

    const count = await withAdmin(async (client) =>
      (await client.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND client_ref = $2", [sana.orgId, draft.id])).rows[0].n,
    );
    expect(count).toBe(1);
    expect(draftOf(await call(sana.token, "view_draft"))).toBeNull();
  });

  it("keeps each user's draft to themselves", async () => {
    const bilal = await seededPerson("Bilal Butt");
    await call(sana.token, "add_to_draft", { items: [{ product: "Basmati Rice 5kg", quantity: 7 }] });
    expect(draftOf(await call(bilal.token, "view_draft"))).toBeNull();
    await confirmedCall(bilal.token, "clear_draft", {}, "CLEAR");
    expect(draftOf(await call(sana.token, "view_draft"))?.items[0]?.quantity).toBe(7);
    await confirmedCall(sana.token, "clear_draft", {}, "CLEAR");
  });
});

describe("the draft clean-up alarm", () => {
  it("clears a draft untouched for a day, and keeps a fresh one", async () => {
    const person = await seededPerson("Nida Nasir");
    await call(person.token, "add_to_draft", { items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const stub = stubOf(person);

    // Fresh: the alarm leaves it and sets itself for a day after the last change.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).not.toBeNull();

    // A day idle: the alarm clears it.
    await runInDurableObject(stub, async (_instance: UserState, state) => {
      const draft = (await state.storage.get<Draft>("draft"))!;
      await state.storage.put("draft", { ...draft, updated_at: new Date(Date.now() - DRAFT_IDLE_MS - 1000).toISOString() });
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft()).toBeNull();
  });
});

describe("the write rate limit", () => {
  it(`lets exactly ${WRITE_LIMIT} of 25 truly simultaneous write calls through`, async () => {
    const person = await seededPerson("Omar Ozair");
    const replies = await Promise.all(Array.from({ length: 25 }, () => call(person.token, "clear_draft")));
    const limited = replies.filter((r) => r.result?.isError);
    expect(replies.length - limited.length).toBe(WRITE_LIMIT);
    expect(limited).toHaveLength(25 - WRITE_LIMIT);
    for (const reply of limited) {
      const text = reply.result?.content?.[0]?.text as string;
      expect(text).toMatch(/Rate limit reached/);
      expect(text).toMatch(/Try again in \d+ second/);
      expect(text).toContain("retrying sooner will be refused");
    }
  });

  it("checks every write tool, not just the draft tools, and never read-only ones", async () => {
    const person = await seededPerson("Hina Haider");
    for (let i = 0; i < WRITE_LIMIT; i++) await call(person.token, "clear_draft");
    const order = await call(person.token, "create_order", { customer_email: "nobody@example.com", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    expect(order.result?.content?.[0]?.text).toMatch(/Rate limit reached/);
    const playbook = await call(person.token, "update_company_playbook", { monthly_revenue_target: 1, targets_note: "", product_terms: "", signoff_steps: "" });
    expect(playbook.result?.content?.[0]?.text).toMatch(/Rate limit reached/);
    // Reads still work while writes are limited.
    expect((await call(person.token, "view_draft")).result?.isError).toBeFalsy();
    expect((await call(person.token, "who_am_i")).result?.isError).toBeFalsy();
  });

  it("frees a slot once the oldest call is a minute old", async () => {
    const stub = userStateFor(namespace(), { orgId: "org_rate_window", userId: "user_window" });
    const start = 1_000_000;
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.checkWrite(start + i)).ok).toBe(true);
    const refused = await stub.checkWrite(start + 30_000);
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect((await stub.checkWrite(start + 60_001)).ok).toBe(true);
  });
});
