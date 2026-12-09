import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deliver, type DeliverMessage } from "../src/events/delivery";
import { transport } from "../src/events/webhook";
import { placeOrder } from "../src/sales/place-order";
import { userStateFor } from "../src/state/stub";
import type { TenantContext } from "../src/tenant/context";
import { resolvePlacement, tenantDb } from "../src/tenant/router";
import { call, mcp } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// Step 15: events through a transactional outbox, delivered by poll and by
// signed webhook, only ever to the company the event happened in.

const EVENTS = { extensions: { "io.modelcontextprotocol/events": {} } };
const e = env as unknown as Env;

// The outbound HTTP the events code makes (DNS lookups and webhooks) goes
// through transport.fetch; here it is a fake internet.
type Sent = { url: string; headers: Record<string, string>; raw: string; body: Record<string, any> };
const sent: Sent[] = [];
const DNS: Record<string, string> = { "hooks.example.com": "93.184.216.34", "inside.example.com": "10.1.2.3" };
const statusFor: Record<string, number> = {};
const realFetch = transport.fetch;
beforeAll(() => {
  transport.fetch = async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "cloudflare-dns.com") {
      const ip = DNS[url.searchParams.get("name") ?? ""];
      return Response.json({ Answer: ip && url.searchParams.get("type") === "A" ? [{ type: 1, data: ip }] : [] });
    }
    const raw = String(init?.body ?? "");
    const body = JSON.parse(raw) as Record<string, any>;
    if (body.type === "verification") return Response.json({ challenge: body.challenge });
    sent.push({ url: input, headers: Object.fromEntries(new Headers(init?.headers).entries()), raw, body });
    return new Response(null, { status: statusFor[url.pathname] ?? 200 });
  };
});
afterAll(() => {
  transport.fetch = realFetch;
});

type Member = Person & { userId: string; customer: string };
async function seeded(name: string): Promise<Member> {
  const person = await newPerson(name);
  await seedDemoData(person.orgId);
  const user = await e.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(person.email).first<{ id: string }>();
  const customer = await withAdmin(async (c) => (await c.query("SELECT email FROM customers WHERE org_id = $1 AND name = 'Karachi Foods'", [person.orgId])).rows[0].email as string);
  return { ...person, userId: user!.id, customer };
}

// any: event results are shapes the shared test client does not model.
type Json = Record<string, any>;
const rpc = async (p: Member, method: string, params: Json) => (await mcp(p.token, method, params, EVENTS)) as unknown as { result?: Json; error?: { code: number; message: string; data?: Json } };
const poll = (p: Member, name: string, cursor: string | null, args: Json = {}) => rpc(p, "events/poll", { name, arguments: args, cursor });
const order = async (p: Member, quantity = 1, order_date = "2026-11-15") => {
  const reply = await call(p.token, "create_order", { customer_email: p.customer, items: [{ product: "Sugar 5kg", quantity }], order_date });
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeFalsy();
  return reply.result!.structuredContent as { order_id: string; total: number };
};
const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
const subscribe = (p: Member, url: string, key = secret(), name = "order.created", args: Json = {}) =>
  rpc(p, "events/subscribe", { name, arguments: args, delivery: { mode: "webhook", url, secret: key } });

async function until<T>(check: () => T | undefined | Promise<T | undefined>, what: string): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

let amna: Member; // admin of company A
let bilal: Member; // admin of company B
beforeAll(async () => {
  amna = await seeded("Amna Akhtar");
  bilal = await seeded("Bilal Butt");
});

describe("the Events extension", () => {
  it("is declared by the server and lists two events, by poll and webhook", async () => {
    const discover = JSON.stringify((await mcp(amna.token, "server/discover")).result ?? {});
    expect(discover).toContain("io.modelcontextprotocol/events");
    const list = await rpc(amna, "events/list", {});
    expect(list.result?.events.map((x: Json) => x.name)).toEqual(["order.created", "sales.threshold_reached"]);
    for (const event of list.result!.events) {
      expect(event.delivery).toEqual(["poll", "webhook"]);
      expect(event.payloadSchema.type).toBe("object");
    }
  });

  it("delivers order.created by poll, with a small payload and no personal data", async () => {
    const start = (await poll(amna, "order.created", null)).result!;
    expect(start).toMatchObject({ events: [], hasMore: false, truncated: false });
    const placed = await order(amna, 2);
    const page = (await poll(amna, "order.created", start.cursor)).result!;
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ name: "order.created", data: { order_id: placed.order_id, customer_name: "Karachi Foods", total: placed.total } });
    expect(page.events[0].eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(page.events[0])).not.toContain("@");
    // The next poll from the new cursor is empty; a filter above the total hides it.
    expect((await poll(amna, "order.created", page.cursor)).result!.events).toEqual([]);
    expect((await poll(amna, "order.created", start.cursor, { min_total: placed.total + 1 })).result!.events).toEqual([]);
  });

  it("answers push and unknown names with the extension's errors", async () => {
    expect((await rpc(amna, "events/stream", { name: "order.created", arguments: {}, cursor: null })).error).toMatchObject({ code: -32026, data: { feature: "deliveryMode", value: "push" } });
    expect((await poll(amna, "order.deleted", null)).error?.code).toBe(-32023);
    expect((await poll(amna, "order.created", null, { customer: "x" })).error?.code).toBe(-32602);
  });

  it("writes no event for an order that rolls back", async () => {
    const start = (await poll(amna, "order.created", null)).result!.cursor;
    const placement = await resolvePlacement(e as never, amna.orgId);
    const ctx: TenantContext = { orgId: amna.orgId, userId: amna.userId, role: "admin", clientId: "test", tier: placement.tier, requestId: "rollback-test" };
    const db = tenantDb(e as never, ctx, placement);
    // The order and its events are written, then something fails before the commit.
    const failingWrite: typeof db.write = (work) =>
      db.write(async (q) => {
        await work(q);
        throw new Error("failed after the outbox insert");
      });
    await expect(placeOrder(failingWrite, ctx, { customer_email: amna.customer, items: [{ product: "Sugar 5kg", quantity: 1 }] }, "rollback-ref")).rejects.toThrow("after the outbox insert");
    expect((await poll(amna, "order.created", start)).result!.events).toEqual([]);
    const orders = await withAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND client_ref = 'rollback-ref'", [amna.orgId])).rows[0].n);
    expect(orders).toBe(0);
  });

  it("raises sales.threshold_reached once when a month's sales cross the company's threshold", async () => {
    const monthTotal = await withAdmin(async (c) =>
      Number(
        (
          await c.query(
            "SELECT coalesce(sum(oi.quantity * oi.unit_price), 0) AS t FROM orders o JOIN order_items oi USING (org_id, order_id) WHERE o.org_id = $1 AND o.order_date >= '2026-10-01' AND o.order_date < '2026-11-01'",
            [amna.orgId],
          )
        ).rows[0].t,
      ),
    );
    const saved = await call(amna.token, "update_company_settings", { monthly_sales_threshold: Math.round(monthTotal + 1) });
    expect(saved.result?.isError).toBeFalsy();
    const start = (await poll(amna, "sales.threshold_reached", null)).result!.cursor;

    const crossing = await order(amna, 5, "2026-10-20");
    await order(amna, 5, "2026-10-21");
    const page = (await poll(amna, "sales.threshold_reached", start)).result!;
    expect(page.events).toHaveLength(1);
    expect(page.events[0].data).toMatchObject({ month: "2026-10", threshold: Math.round(monthTotal + 1), order_id: crossing.order_id });
  });

  it("offers list_recent_events as the fallback, with a suggested next step", async () => {
    const reply = await call(amna.token, "list_recent_events", { limit: 50 });
    const events = reply.result?.structuredContent?.events as Json[];
    expect(events.length).toBeGreaterThanOrEqual(3);
    const threshold = events.find((x) => x.name === "sales.threshold_reached")!;
    expect(threshold.suggested_next).toContain("generate_sales_report");
    expect(reply.result?.content?.[0]?.text).toContain("order.created");
  });
});

describe("tenant isolation", () => {
  it("never shows one company's events to another, by poll or list_recent_events", async () => {
    const amnas = (await poll(amna, "order.created", "0")).result!.events as Json[];
    expect(amnas.length).toBeGreaterThan(0);
    // Bilal's company has its own sequence: even from cursor 0 he sees only his own (none yet).
    expect((await poll(bilal, "order.created", "0")).result!.events).toEqual([]);
    expect((await poll(bilal, "sales.threshold_reached", "0")).result!.events).toEqual([]);
    const recent = await call(bilal.token, "list_recent_events", { limit: 50 });
    expect(recent.result?.structuredContent?.events).toEqual([]);
    const ids = new Set(amnas.map((x) => x.data.order_id));
    expect(JSON.stringify(recent.result)).not.toMatch(new RegExp([...ids].join("|")));
  });

  it("delivers a webhook only to subscribers in the company where the event happened", { timeout: 60_000 }, async () => {
    const keyA = secret();
    const subA = await subscribe(amna, "https://hooks.example.com/a", keyA);
    const subB = await subscribe(bilal, "https://hooks.example.com/b");
    expect(subA.result?.id).toMatch(/^sub_[0-9a-f]{24}$/);
    expect(subB.result?.id).not.toBe(subA.result?.id);

    const placed = await order(amna, 1);
    const hit = await until(() => sent.find((s) => s.body.data?.order_id === placed.order_id), "the webhook for Amna's order");
    expect(hit.url).toBe("https://hooks.example.com/a");
    expect(hit.body).toMatchObject({ name: "order.created", data: { order_id: placed.order_id } });
    expect(hit.headers["x-mcp-subscription-id"]).toBe(subA.result?.id);

    // The signature checks out with Amna's secret.
    const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(keyA.slice(6)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${hit.headers["webhook-id"]}.${hit.headers["webhook-timestamp"]}.${hit.raw}`));
    expect(hit.headers["webhook-signature"]).toBe(`v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`);

    // And Bilal's order reaches only Bilal's hook.
    const his = await order(bilal, 1);
    const hisHit = await until(() => sent.find((s) => s.body.data?.order_id === his.order_id), "the webhook for Bilal's order");
    expect(hisHit.url).toBe("https://hooks.example.com/b");
    expect(sent.filter((s) => s.url.endsWith("/b")).every((s) => s.body.data.order_id !== placed.order_id)).toBe(true);
    expect(sent.filter((s) => s.url.endsWith("/a")).every((s) => s.body.data.order_id !== his.order_id)).toBe(true);
  });
});

describe("webhook subscriptions", () => {
  it("refuses URLs that are not https or point to a private or local address", async () => {
    for (const url of [
      "http://hooks.example.com/x",
      "https://localhost/x",
      "https://printer.local/x",
      "https://10.0.0.1/x",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/x",
      "https://inside.example.com/x",
      "https://user:pass@hooks.example.com/x",
      "https://nowhere.example.com/x",
    ]) {
      expect((await subscribe(amna, url)).error?.code, url).toBe(-32602);
    }
    expect((await subscribe(amna, "https://hooks.example.com/x", "not-a-secret")).error?.code).toBe(-32602);
    const push = await rpc(amna, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "push" } });
    expect(push.error?.code).toBe(-32026);
  });

  it("gives the same subscription the same ID, and unsubscribes it", async () => {
    const first = await subscribe(amna, "https://hooks.example.com/again");
    const second = await subscribe(amna, "https://hooks.example.com/again");
    expect(second.result?.id).toBe(first.result?.id);
    expect(Date.parse(first.result?.refreshBefore)).toBeGreaterThan(Date.now());
    const gone = await rpc(amna, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks.example.com/again" } });
    expect(gone.error).toBeUndefined();
    expect((await rpc(amna, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks.example.com/again" } })).error?.code).toBe(-32023);
  });

  it("ignores a duplicate delivery of the same event", async () => {
    const sub = await subscribe(amna, "https://hooks.example.com/dup");
    const event = (await poll(amna, "order.created", "0")).result!.events[0] as Json;
    const message: DeliverMessage = {
      kind: "deliver",
      envelope: { orgId: amna.orgId, userId: amna.userId, requestId: "dup-test" },
      subId: sub.result!.id,
      event: { ...(event as DeliverMessage["event"]), cursor: "1" },
    };
    const before = sent.filter((s) => s.url.endsWith("/dup")).length;
    expect(await deliver(message, e as never)).toBe("sent");
    expect(await deliver(message, e as never)).toBe("duplicate");
    expect(sent.filter((s) => s.url.endsWith("/dup")).length).toBe(before + 1);
  });

  it("stops delivering to a user removed from the company, and drops a subscription the receiver says is gone", async () => {
    const kiran = await seeded("Kiran Khan");
    const sub = await subscribe(kiran, "https://hooks.example.com/kiran");
    await order(kiran, 1);
    const event = (await poll(kiran, "order.created", "0")).result!.events[0] as Json;
    const message: DeliverMessage = {
      kind: "deliver",
      envelope: { orgId: kiran.orgId, userId: kiran.userId, requestId: "removal-test" },
      subId: sub.result!.id,
      event: { ...(event as DeliverMessage["event"]), eventId: crypto.randomUUID(), cursor: "1" },
    };
    await e.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(kiran.userId, kiran.orgId).run();
    expect(await deliver(message, e as never)).toBe("subscriber_removed");
    expect(await userStateFor(e.USER_STATE, { orgId: kiran.orgId, userId: kiran.userId }).listSubscriptions()).toEqual([]);
    const index = await withAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM event_subscribers WHERE org_id = $1", [kiran.orgId])).rows[0].n);
    expect(index).toBe(0);

    statusFor["/gone"] = 410;
    const gone = await subscribe(amna, "https://hooks.example.com/gone");
    const result = await deliver({ ...message, envelope: { orgId: amna.orgId, userId: amna.userId, requestId: "gone-test" }, subId: gone.result!.id }, e as never);
    expect(result).toBe("subscription_removed");
    const left = (await userStateFor(e.USER_STATE, { orgId: amna.orgId, userId: amna.userId }).listSubscriptions()) as unknown as { id: string }[];
    expect(left.some((s) => s.id === gone.result!.id)).toBe(false);
  });
});
