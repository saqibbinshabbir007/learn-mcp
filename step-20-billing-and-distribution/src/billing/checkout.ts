// Starting a Stripe Checkout for a plan (step 20), and the upgrade link that
// opens it outside the chat.
//
// A Checkout session is always created here, on the server, for the company
// in the verified context and only for one of its admins, and recorded against
// that company in Neon before anyone is sent to Stripe. The webhook later
// finds the company by that record.
//
// The upgrade link (/billing/checkout?t=...) is what a limit message, the
// get_my_plan widget and clients without elicitation show. It carries a token
// sealed with HMAC that names the company, the admin, the plan and an expiry,
// so it cannot be edited to another company or plan. Opening it re-checks
// that the person is still an admin before a session is made.
import type { TenantDb } from "../tenant/router";
import { PlanCode, type CompanyPlan } from "./plans";
import { recordCheckoutSession } from "./store";
import type { CheckoutSession, StripeApi } from "./stripe";

/** An upgrade link works for this long. */
export const UPGRADE_LINK_TTL_SECONDS = 60 * 60;

export type CheckoutDeps = {
  stripe: StripeApi;
  /** Stripe price IDs for the paid plans, from the Worker's vars. */
  prices: Partial<Record<PlanCode, string>>;
  baseUrl: string;
  billingDb: (orgId: string) => TenantDb;
};

/** Creates and records a Checkout session for one company. The caller has checked the role. */
export async function startCheckout(deps: CheckoutDeps, orgId: string, userId: string, plan: PlanCode): Promise<CheckoutSession> {
  const price = deps.prices[plan] ?? "";
  const session = await deps.stripe.createCheckoutSession({
    plan,
    price,
    successUrl: `${deps.baseUrl}/billing/done`,
    cancelUrl: `${deps.baseUrl}/billing/cancelled`,
  });
  await recordCheckoutSession(deps.billingDb(orgId), orgId, session.id, plan, userId);
  return session;
}

/** Why a company cannot move to a plan, or null when it can. */
export function upgradeProblem(current: CompanyPlan, target: { code: PlanCode; rank: number }): string | null {
  if (target.code === "free") return "The free plan needs no checkout. To stop a paid plan, cancel it in the Stripe customer portal.";
  if (target.rank <= current.rank) return `The company is already on the ${current.name} plan, which includes everything in ${target.code}.`;
  return null;
}

type LinkClaims = { o: string; u: string; p: PlanCode; e: number };

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const fromB64url = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function sign(secret: string, payload: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  // "upgrade-link:" keeps these signatures apart from anything else the same secret signs.
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`upgrade-link:${payload}`)));
}

/** A link an admin can open to pay for a plan. Mint it only for an admin. */
export async function upgradeLink(secret: string, baseUrl: string, orgId: string, userId: string, plan: PlanCode, nowSeconds = Math.floor(Date.now() / 1000)): Promise<string> {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ o: orgId, u: userId, p: plan, e: nowSeconds + UPGRADE_LINK_TTL_SECONDS } satisfies LinkClaims)));
  const signature = b64url(await sign(secret, payload));
  return `${baseUrl}/billing/checkout?t=${payload}.${signature}`;
}

/** The claims of a link token, or null if it is changed, expired or malformed. */
export async function readUpgradeLink(secret: string, token: string | null, nowSeconds = Math.floor(Date.now() / 1000)): Promise<{ orgId: string; userId: string; plan: PlanCode } | null> {
  if (!token || token.length > 1000) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  try {
    const expected = await sign(secret, payload);
    const given = fromB64url(signature);
    if (given.length !== expected.length) return null;
    let diff = 0;
    for (let i = 0; i < given.length; i++) diff |= given[i]! ^ expected[i]!;
    if (diff !== 0) return null;
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as LinkClaims;
    const plan = PlanCode.safeParse(claims.p);
    if (!plan.success || typeof claims.o !== "string" || typeof claims.u !== "string" || typeof claims.e !== "number") return null;
    if (claims.e < nowSeconds) return null;
    return { orgId: claims.o, userId: claims.u, plan: plan.data };
  } catch {
    return null;
  }
}

function page(title: string, text: string, status = 200): Response {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1f2328}h1{font-size:1.3rem}</style></head>
<body><h1>${escape(title)}</h1><p>${escape(text)}</p></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

export type CheckoutRouteDeps = CheckoutDeps & {
  secret: string;
  isAdmin: (userId: string, orgId: string) => Promise<boolean>;
  planOf: (orgId: string) => Promise<CompanyPlan>;
  rankOf: (plan: PlanCode) => Promise<number>;
};

/** GET /billing/checkout?t=..., /billing/done and /billing/cancelled. */
export async function handleBillingPage(request: Request, deps: CheckoutRouteDeps): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/billing/done") {
    return page("Thank you", "Stripe has your payment. Your plan changes as soon as Stripe confirms it to Stockroom, usually within a minute. Go back to the chat and ask for your plan to check.");
  }
  if (url.pathname === "/billing/cancelled") return page("Checkout cancelled", "Nothing was charged and your plan has not changed. You can close this page.");

  const claims = await readUpgradeLink(deps.secret, url.searchParams.get("t"));
  if (!claims) return page("This link has expired", "Upgrade links work for one hour. Ask for your plan in the chat again to get a new one.", 400);
  // Authority now, not when the link was made: the person may have been demoted since.
  if (!(await deps.isAdmin(claims.userId, claims.orgId))) {
    return page("Only admins can upgrade", "Only an owner or admin of the company can change its plan. Ask one of them to upgrade.", 403);
  }
  const current = await deps.planOf(claims.orgId);
  const problem = upgradeProblem(current, { code: claims.plan, rank: await deps.rankOf(claims.plan) });
  if (problem) return page("No upgrade needed", problem, 409);
  try {
    const session = await startCheckout(deps, claims.orgId, claims.userId, claims.plan);
    return new Response(null, { status: 303, headers: { location: session.url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  } catch (error) {
    console.error(JSON.stringify({ event: "checkout_error", orgId: claims.orgId, kind: (error as Error).name }));
    return page("Checkout is not available just now", "Nothing was charged. Try again in a few minutes.", 503);
  }
}
