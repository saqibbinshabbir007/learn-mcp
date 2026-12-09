// POST /billing/stripe-webhook: Stripe tells us a payment or a cancellation
// happened (step 20). This is the only thing that changes a company's plan.
//
// 1. Verify Stripe's signature over the raw body, with a five-minute window.
// 2. Find the company through one narrow lookup: the Checkout session ID we
//    recorded when that company's admin started checkout, or the
//    subscription ID stored when it completed. Never from metadata or
//    anything else a client could have set.
// 3. Apply the change with the company set, once per event, ignoring an
//    event older than the last change applied (src/billing/store.ts).
import { z } from "zod";
import type { TenantDb } from "../tenant/router";
import { applyPlanEvent, forgetCachedPlan, type EventOutcome, type PlanChange } from "./store";

/** Stripe signs within this many seconds of sending; anything older is refused as a possible replay. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_WEBHOOK_BYTES = 64 * 1024;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The Stripe-Signature header for a body, as Stripe computes it. Used by the tests and the local walkthrough. */
export async function stripeSignature(secret: string, body: string, timestamp: number): Promise<string> {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

/** Checks a Stripe-Signature header: t=<seconds>,v1=<hex>[,v1=<hex>]. */
export async function verifyStripeSignature(secret: string, body: string, header: string | null, nowSeconds: number): Promise<boolean> {
  if (!header) return false;
  const parts = header.split(",").map((part) => part.trim().split("=") as [string, string]);
  const timestamp = Number(parts.find(([k]) => k === "t")?.[1]);
  const signatures = parts.filter(([k]) => k === "v1").map(([, v]) => v ?? "");
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = await hmacHex(secret, `${timestamp}.${body}`);
  return signatures.some((signature) => sameText(signature, expected));
}

const StripeId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_]{1,250}$`));

const StripeEvent = z.object({
  id: StripeId("evt"),
  type: z.string().min(1).max(100),
  created: z.number().int().positive(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

const CompletedSession = z.object({
  id: StripeId("cs_test"),
  customer: StripeId("cus").nullable().optional(),
  subscription: StripeId("sub").nullable().optional(),
  payment_status: z.string().optional(),
});
const Subscription = z.object({ id: StripeId("sub"), status: z.string() });

/** Subscription statuses that mean the company no longer has the paid plan. */
const ENDED = new Set(["canceled", "unpaid", "incomplete_expired"]);

export type WebhookDeps = {
  secret: string | undefined;
  cache: KVNamespace;
  billingDb: (orgId: string) => TenantDb;
  ownerOf: (kind: "checkout_session" | "subscription", id: string) => Promise<string | null>;
  nowSeconds?: number;
};

const answer = (status: number, body: Record<string, unknown>) => Response.json(body, { status });

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: "stripe_webhook", ...fields }));
}

export async function handleStripeWebhook(request: Request, deps: WebhookDeps): Promise<Response> {
  if (!deps.secret) return answer(503, { error: "Billing is not configured on this server." });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_WEBHOOK_BYTES) return answer(413, { error: "Too large." });
  const body = await request.text();
  if (body.length > MAX_WEBHOOK_BYTES) return answer(413, { error: "Too large." });

  const now = deps.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!(await verifyStripeSignature(deps.secret, body, request.headers.get("stripe-signature"), now))) {
    log({ outcome: "bad_signature" });
    return answer(400, { error: "The signature does not match." });
  }

  let event: z.infer<typeof StripeEvent>;
  try {
    event = StripeEvent.parse(JSON.parse(body));
  } catch {
    return answer(400, { error: "Not a Stripe event." });
  }

  // Which company, and what change. Anything we do not act on is acknowledged, so Stripe stops sending it.
  let lookup: { kind: "checkout_session" | "subscription"; id: string } | null = null;
  let change: PlanChange | null = null;
  if (event.type === "checkout.session.completed") {
    const session = CompletedSession.safeParse(event.data.object);
    if (session.success && session.data.payment_status !== "unpaid") {
      lookup = { kind: "checkout_session", id: session.data.id };
      change = { kind: "subscribed", sessionId: session.data.id, customerId: session.data.customer ?? null, subscriptionId: session.data.subscription ?? null };
    }
  } else if (event.type === "customer.subscription.deleted" || event.type === "customer.subscription.updated") {
    const subscription = Subscription.safeParse(event.data.object);
    if (subscription.success && (event.type === "customer.subscription.deleted" || ENDED.has(subscription.data.status))) {
      lookup = { kind: "subscription", id: subscription.data.id };
      change = { kind: "ended", subscriptionId: subscription.data.id };
    }
  }
  if (!lookup || !change) {
    log({ eventId: event.id, type: event.type, outcome: "not_handled" });
    return answer(200, { received: true, handled: false });
  }

  const orgId = await deps.ownerOf(lookup.kind, lookup.id);
  if (!orgId) {
    // Not a session or subscription this server created: nothing to change, and no company to name.
    log({ eventId: event.id, type: event.type, outcome: "no_company" });
    return answer(200, { received: true, handled: false });
  }

  let outcome: EventOutcome;
  try {
    outcome = await applyPlanEvent(deps.billingDb(orgId), orgId, { id: event.id, type: event.type, created: event.created }, change);
  } catch (error) {
    // A database problem: a 500 makes Stripe deliver the event again later, and the event ID keeps it to one change.
    log({ eventId: event.id, type: event.type, orgId, outcome: "error", kind: (error as Error).name });
    return answer(500, { error: "Try again later." });
  }
  // The next tool call reads the new plan from Neon instead of a cached copy.
  if (outcome === "applied") await forgetCachedPlan(deps.cache, orgId);
  log({ eventId: event.id, type: event.type, orgId, outcome });
  return answer(200, { received: true, handled: outcome === "applied", outcome });
}
