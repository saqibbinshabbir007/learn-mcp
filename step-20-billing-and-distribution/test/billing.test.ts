import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { upgradeLink } from "../src/billing/checkout";
import { callCost, monthsCovered, needsCostConfirmation, usageMonth } from "../src/billing/plans";
import { stripeSignature, verifyStripeSignature } from "../src/billing/webhook";
import { processImportMessage } from "../src/imports/consumer";
import { companyUsageFor } from "../src/state/stub";
import { tenantKey } from "../src/tenant/context";
import { call, confirmedCall, mcp } from "./mcp-client";
import { withAdmin } from "./sales-db";
import { newPerson, setRole, type Person } from "./tenancy/people";

// Step 20: billing that cannot be tricked. Each test that needs a plan sets it
// in Neon (as the owner, as Stripe's webhook would leave it) and clears the
// company's cached plan, so the next call reads it.

const ORIGIN = "http://localhost:8787";
const WEBHOOK_SECRET = "whsec_test_only_0123456789abcdef";
const CONFIRMATION_SECRET = "test-only-confirmation-secret-0123456789abcdef";
type TestEnv = { CACHE: KVNamespace; COMPANY_USAGE: Parameters<typeof companyUsageFor>[0]; DB: D1Database };
const testEnv = env as unknown as TestEnv;

async function setPlan(orgId: string, plan: "free" | "team" | "business", subscriptionId: string | null = null, lastEventAt = 0): Promise<void> {
  await withAdmin((c) =>
    c.query(
      `INSERT INTO company_plans (org_id, plan, status, stripe_subscription_id, last_event_at) VALUES ($1, $2, 'active', $3, $4)
       ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = 'active', stripe_subscription_id = EXCLUDED.stripe_subscription_id, last_event_at = EXCLUDED.last_event_at`,
      [orgId, plan, subscriptionId, lastEventAt],
    ),
  );
  await testEnv.CACHE.delete(tenantKey({ orgId }, "plan"));
}

const planRow = (orgId: string) =>
  withAdmin(async (c) => (await c.query("SELECT plan, status, last_event_at::int AS last_event_at, stripe_subscription_id FROM company_plans WHERE org_id = $1", [orgId])).rows[0] ?? null);

const usage = (orgId: string) => companyUsageFor(testEnv.COMPANY_USAGE, { orgId });

let eventNo = 0;
const newEventId = () => `evt_test_${Date.now()}_${++eventNo}`;

async function sendWebhook(event: Record<string, unknown>, options: { secret?: string; timestamp?: number } = {}): Promise<Response> {
  const body = JSON.stringify(event);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  return exports.default.fetch(`${ORIGIN}/billing/stripe-webhook`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": await stripeSignature(options.secret ?? WEBHOOK_SECRET, body, timestamp) },
    body,
  });
}

const completed = (sessionId: string, created: number, extra: Record<string, unknown> = {}) => ({
  id: newEventId(),
  type: "checkout.session.completed",
  created,
  data: { object: { id: sessionId, customer: "cus_test123", subscription: `sub_test_${sessionId.slice(-12)}`, payment_status: "paid", ...extra } },
});
const deleted = (subscriptionId: string, created: number) => ({
  id: newEventId(),
  type: "customer.subscription.deleted",
  created,
  data: { object: { id: subscriptionId, status: "canceled" } },
});

/** An admin starts checkout through upgrade_plan (the link fallback) and gets the recorded session ID. */
async function checkoutSession(person: Person, plan: "team" | "business"): Promise<string> {
  const reply = await call(person.token, "upgrade_plan", { plan });
  const url = reply.result?.structuredContent?.checkout_url as string;
  expect(url, JSON.stringify(reply)).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
  return url.split("/").pop()!;
}

const userIdOf = async (email: string) => (await testEnv.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(email).first<{ id: string }>())!.id;

describe("plans and costs", () => {
  it("charges reports by the months they cover and imports by their rows", () => {
    expect(monthsCovered("2026-01-15", "2026-03-01")).toBe(3);
    expect(callCost("start_sales_report", {})).toBe(240);
    expect(callCost("generate_sales_report", { from: "2025-01-01", to: "2025-06-30" })).toBe(120);
    expect(callCost("bulk_import_orders", { csv: `header\n${"row\n".repeat(25)}` })).toBe(3);
    expect(callCost("list_orders", {})).toBe(1);
  });
  it("asks first only when a call uses at least a fifth of the plan", () => {
    expect(needsCostConfirmation(240, { monthly_units: 1000 })).toBe(true);
    expect(needsCostConfirmation(240, { monthly_units: 10000 })).toBe(false);
    expect(needsCostConfirmation(1, { monthly_units: 1 })).toBe(false);
  });
});

describe("the Stripe signature", () => {
  it("accepts Stripe's signature, and refuses a changed body, a wrong secret or an old timestamp", async () => {
    const now = 1_800_000_000;
    const header = await stripeSignature(WEBHOOK_SECRET, '{"a":1}', now);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, '{"a":1}', header, now + 10)).toBe(true);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, '{"a":2}', header, now + 10)).toBe(false);
    expect(await verifyStripeSignature("whsec_other", '{"a":1}', header, now + 10)).toBe(false);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, '{"a":1}', header, now + 301)).toBe(false);
    expect(await verifyStripeSignature(WEBHOOK_SECRET, '{"a":1}', null, now)).toBe(false);
  });

  it("refuses an unsigned or wrongly signed webhook before reading it", async () => {
    const forged = await sendWebhook(completed("cs_test_forged", Math.floor(Date.now() / 1000)), { secret: "whsec_attacker" });
    expect(forged.status).toBe(400);
    const replayed = await sendWebhook(completed("cs_test_old", 1_000_000), { timestamp: 1_000_000 });
    expect(replayed.status).toBe(400);
  });
});

// Sign-up is rate limited per address, so these few people are shared across the describe blocks below.
let owner: Person;
let demoted: Person;
let a: Person;
let b: Person;

describe("upgrading", () => {
  beforeAll(async () => {
    [owner, demoted] = await Promise.all([newPerson("Faiza Farooq"), newPerson("Ghulam Gill")]);
    await Promise.all([setPlan(owner.orgId, "free"), setPlan(demoted.orgId, "free")]);
  });

  it("refuses a member who is not an owner or admin, and records no checkout", async () => {
    // A link minted while they were admin, opened after they were demoted, is refused too.
    const link = await upgradeLink(CONFIRMATION_SECRET, ORIGIN, demoted.orgId, await userIdOf(demoted.email), "team");
    await setRole(demoted.email, demoted.orgId, "member");
    const reply = await call(demoted.token, "upgrade_plan", { plan: "team" });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.content?.[0]?.text).toContain("Only an owner or admin");
    const page = await exports.default.fetch(link, { redirect: "manual" });
    expect(page.status).toBe(403);
    const sessions = await withAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM checkout_sessions WHERE org_id = $1", [demoted.orgId])).rows[0].n);
    expect(sessions).toBe(0);
  });

  it("opens Stripe Checkout through a URL-mode elicitation, and changes nothing until the webhook says so", async () => {
    const reply = await mcp(owner.token, "tools/call", { name: "upgrade_plan", arguments: { plan: "team" } }, { elicitation: { form: {}, url: {} } });
    const result = reply.result as Record<string, any>; // any: the input_required shape
    expect(result.resultType, JSON.stringify(reply)).toBe("input_required");
    const request = Object.values(result.inputRequests as Record<string, any>)[0];
    expect(request.params?.mode ?? request.mode).toBe("url");
    expect(request.params?.url ?? request.url).toMatch(/^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_test_/);
    expect(typeof result.requestState).toBe("string");
    // A URL to open, never a form: no fields for card details or anything else.
    expect(request.params?.requestedSchema ?? request.requestedSchema).toBeUndefined();
    expect((await call(owner.token, "get_my_plan")).result?.structuredContent?.plan.code).toBe("free");
  });

  it("gives a signed upgrade link that redirects an admin to Stripe, and rejects an edited one", async () => {
    const link = await upgradeLink(CONFIRMATION_SECRET, ORIGIN, owner.orgId, await userIdOf(owner.email), "business");
    const response = await exports.default.fetch(link, { redirect: "manual" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const edited = link.replace(/t=([^.]+)/, (_m, payload: string) => `t=${payload.slice(0, -2)}xx`);
    expect((await exports.default.fetch(edited, { redirect: "manual" })).status).toBe(400);
  });
});

describe("the webhook", () => {
  beforeAll(async () => {
    [a, b] = await Promise.all([newPerson("Hina Hashmi"), newPerson("Imran Iqbal")]);
    await Promise.all([setPlan(a.orgId, "free"), setPlan(b.orgId, "free")]);
  });

  it("finds the company from the recorded session, never from metadata naming another company", async () => {
    const session = await checkoutSession(a, "team");
    const event = completed(session, Math.floor(Date.now() / 1000), { metadata: { org_id: b.orgId, orgId: b.orgId }, client_reference_id: b.orgId });
    const response = await sendWebhook(event);
    expect(await response.json()).toMatchObject({ handled: true, outcome: "applied" });
    expect(await planRow(a.orgId)).toMatchObject({ plan: "team", status: "active" });
    expect(await planRow(b.orgId)).toMatchObject({ plan: "free" });
    expect((await call(a.token, "get_my_plan")).result?.structuredContent).toMatchObject({ plan: { code: "team" }, limit: 10000 });
    expect((await call(b.token, "get_my_plan")).result?.structuredContent).toMatchObject({ plan: { code: "free" }, limit: 1000 });
  });

  it("ignores a completed session this server never recorded", async () => {
    const response = await sendWebhook(completed("cs_test_neverrecorded123", Math.floor(Date.now() / 1000)));
    expect(await response.json()).toMatchObject({ handled: false });
    expect(await planRow(b.orgId)).toMatchObject({ plan: "free" });
  });

  it("applies an event delivered twice only once, and an older event after a newer one changes nothing", async () => {
    // Faiza's company: still free, with no Stripe events yet.
    const person = owner;
    const now = Math.floor(Date.now() / 1000);

    const teamSession = await checkoutSession(person, "team");
    const first = completed(teamSession, now - 300);
    expect(await (await sendWebhook(first)).json()).toMatchObject({ outcome: "applied" });
    const subscription = (await planRow(person.orgId))!.stripe_subscription_id as string;

    // The subscription is cancelled (the newest event)...
    expect(await (await sendWebhook(deleted(subscription, now))).json()).toMatchObject({ outcome: "applied" });
    expect(await planRow(person.orgId)).toMatchObject({ plan: "free", status: "canceled" });

    // ...then Stripe delivers the first event again: the same event ID changes nothing.
    expect(await (await sendWebhook(first)).json()).toMatchObject({ handled: false, outcome: "duplicate" });
    // ...and an older, different event arrives late: it is recorded but does not undo the cancellation.
    const businessSession = await checkoutSession(person, "business");
    expect(await (await sendWebhook(completed(businessSession, now - 100))).json()).toMatchObject({ outcome: "older_than_current" });

    expect(await planRow(person.orgId)).toMatchObject({ plan: "free", status: "canceled", last_event_at: now });
    const events = await withAdmin(async (c) => (await c.query("SELECT outcome FROM stripe_events WHERE org_id = $1 ORDER BY received_at", [person.orgId])).rows.map((r) => r.outcome));
    expect(events).toEqual(["applied", "applied", "older_than_current"]);
  });
});

describe("usage limits", () => {
  it("lets exactly the remaining calls through when twenty arrive at once", async () => {
    const person = b;
    await setPlan(person.orgId, "free");
    // 995 of the free plan's 1,000 units are already used this month.
    const already = await usage(person.orgId).used(usageMonth());
    await usage(person.orgId).consume(usageMonth(), 995 - already, 1000);
    const replies = await Promise.all(Array.from({ length: 20 }, () => call(person.token, "list_orders", { limit: 1 })));
    const passed = replies.filter((r) => !r.result?.isError).length;
    const limited = replies.filter((r) => r.result?.structuredContent?.limit_reached === true);
    expect(passed).toBe(5);
    expect(limited).toHaveLength(15);
    expect(await usage(person.orgId).used(usageMonth())).toBe(1000);

    // The message is clear and recoverable: what happened, when it resets, and for an admin a link that opens outside the chat.
    const text = limited[0]!.result!.content![0]!.text;
    expect(text).toContain("Monthly limit reached");
    expect(text).toContain("Nothing was done");
    expect(text).toMatch(/\/billing\/checkout\?t=/);
    // get_my_plan still works at the limit, and costs nothing.
    expect((await call(person.token, "get_my_plan")).result?.structuredContent).toMatchObject({ used: 1000, remaining: 0, can_upgrade: true });
  });

  it("gives a member the limit message without an upgrade link", async () => {
    // Ghulam was demoted to member in the upgrading tests.
    const person = demoted;
    await usage(person.orgId).consume(usageMonth(), 1000, 1000);
    const reply = await call(person.token, "list_orders", { limit: 1 });
    expect(reply.result?.structuredContent).toMatchObject({ limit_reached: true, upgrade_url: null });
    expect(reply.result?.content?.[0]?.text).toContain("An owner or admin of the company can upgrade");
  });

  it("counts each company's usage on its own", async () => {
    const usedBy = async (p: Person) => (await call(p.token, "get_my_plan")).result?.structuredContent?.used as number;
    const [busyBefore, quietBefore] = [await usedBy(a), await usedBy(b)];
    for (let i = 0; i < 3; i++) await call(a.token, "list_orders", { limit: 1 });
    expect(await usedBy(a)).toBe(busyBefore + 3);
    expect(await usedBy(b)).toBe(quietBefore);
  });

  it("asks before a year-long report on the free plan, stating its share of the limit", async () => {
    // Faiza's company is still on the free plan: the upgrades above never got a webhook.
    const person = owner;
    const before = await usage(person.orgId).used(usageMonth());
    const first = await call(person.token, "start_sales_report", { year: 2025 });
    expect(first.result?.content?.[0]?.text).toContain("This uses 240 of the 1000 monthly units in the company's Free plan (24 percent).");
    expect(await usage(person.orgId).used(usageMonth())).toBe(before);
    const form = await mcp(person.token, "tools/call", { name: "start_sales_report", arguments: { year: 2025 } }, { elicitation: { form: {} } });
    expect((form.result as Record<string, unknown>).resultType).toBe("input_required");

    const confirmed = await confirmedCall(person.token, "start_sales_report", { year: 2025 }, "USE");
    expect(confirmed.result?.structuredContent?.run_id).toBeTruthy();
    expect(await usage(person.orgId).used(usageMonth())).toBe(before + 240);
  });
});

describe("a cancellation while work is queued", () => {
  it("stops a report waiting for approval instead of publishing it on the old plan", { timeout: 60_000 }, async () => {
    const person = a;
    const subscription = `sub_test_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
    await setPlan(person.orgId, "team", subscription, 100);
    const runId = (await call(person.token, "start_sales_report", { year: 2025 })).result?.structuredContent?.run_id as string;
    expect(runId).toBeTruthy();
    for (let i = 0; i < 80; i++) {
      const status = (await call(person.token, "get_report_status", { run_id: runId })).result?.structuredContent?.status;
      if (status === "awaiting_approval") break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(await (await sendWebhook(deleted(subscription, Math.floor(Date.now() / 1000)))).json()).toMatchObject({ outcome: "applied" });
    await call(person.token, "approve_report", { run_id: runId });
    let status: Record<string, unknown> | undefined;
    for (let i = 0; i < 80; i++) {
      status = (await call(person.token, "get_report_status", { run_id: runId })).result?.structuredContent;
      if (status?.status === "cancelled") break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(status).toMatchObject({ status: "cancelled" });
    const reason = await withAdmin(async (c) => (await c.query("SELECT refused_reason FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid", [person.orgId, runId])).rows[0].refused_reason);
    expect(reason).toContain("started on the team plan");
  });

  it("stops a queued import at its next row once the plan it started on has ended", async () => {
    const person = b;
    await setPlan(person.orgId, "free");
    const userId = await userIdOf(person.email);
    const importId = await withAdmin(async (c) =>
      (await c.query("INSERT INTO imports (org_id, started_by, total_rows) VALUES ($1, $2, 1) RETURNING import_id::text AS id", [person.orgId, userId])).rows[0].id as string,
    );
    // The message was queued while the company was on the team plan.
    await processImportMessage(env as never, {
      envelope: { orgId: person.orgId, userId, requestId: "billing-test" },
      import_id: importId,
      rows: [{ row_no: 1, fields: ["2026-11-01", "nobody@example.com", "Basmati Rice 5kg", "1"] }],
      plan: "team",
    });
    const row = await withAdmin(async (c) => (await c.query("SELECT status, refused_reason FROM imports WHERE org_id = $1 AND import_id = $2::uuid", [person.orgId, importId])).rows[0]);
    expect(row).toMatchObject({ status: "refused", refused_reason: expect.stringContaining("started on the team plan") });
  });
});
