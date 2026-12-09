import type { Identity } from "../auth/identity";
import type { CompanyPlan } from "../billing/plans";

/** How a company's data is stored: in the shared database, or in its own Neon database. */
export type Tier = "shared" | "dedicated";

/**
 * Everything a handler may know about the caller, resolved once per request
 * from the verified token, the membership table and the tenants table.
 * No tool, resource or prompt takes any of it as input.
 */
export interface TenantContext extends Identity {
  tier: Tier;
  /** Ties together the log lines, and later the background work, of one request. */
  requestId: string;
  /** The company's plan for this request (step 20), read once in the /mcp guard. Background work has none. */
  plan?: CompanyPlan;
}

/** The part of the tenant context every background message, Workflow run, task and event carries (steps 12 to 15). */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

const SAFE_PART = /^[A-Za-z0-9_.-]{1,128}$/;

function checkPart(part: string): string {
  // A ":" inside a part could make two different keys look alike, for example
  // ("a:b", "c") and ("a", "b:c"). Parts are plain names, so refuse it.
  if (!SAFE_PART.test(part)) throw new Error(`Invalid key part: ${JSON.stringify(part)}`);
  return part;
}

/** A KV key that starts with the company: org:<orgId>:<part>:<part>. Two companies can never share one. */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

/** A Durable Object name for one user in one company: org:<orgId>:user:<userId> (step 11). */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${checkPart(ctx.orgId)}:user:${checkPart(ctx.userId)}`;
}

/** A Durable Object name for company-wide state: org:<orgId> (step 20, the plan's usage count). */
export function tenantCompanyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checkPart(ctx.orgId)}`;
}

/** The envelope to attach to background work started by this request. */
export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
