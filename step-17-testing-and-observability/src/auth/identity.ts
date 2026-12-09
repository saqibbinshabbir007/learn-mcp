import { z } from "zod";

export const Role = z.enum(["admin", "member"]);
export type Role = z.infer<typeof Role>;

/** Who is calling, as the tools see it. Built only from a verified token plus D1. */
export interface Identity {
  userId: string;
  orgId: string;
  role: Role;
  clientId: string;
}

/** The claims we rely on from a token that requireMcpAuth has already verified. */
const TokenClaims = z.object({
  sub: z.string().min(1),
  azp: z.string().min(1),
  org_id: z.string().min(1),
});

export type IdentityResult =
  | { ok: true; identity: Identity }
  | { ok: false; reason: string };

/**
 * Turns verified token claims into an identity.
 *
 * - The user is the token's subject.
 * - The company is the one chosen when the user connected, carried in org_id.
 *   It never comes from a tool argument.
 * - The role is read from the member table on every request, so removing a
 *   member or changing their role takes effect on their next call, without
 *   waiting for the token to expire.
 */
export async function resolveIdentity(db: D1Database, claims: unknown): Promise<IdentityResult> {
  const parsed = TokenClaims.safeParse(claims);
  if (!parsed.success) {
    return { ok: false, reason: "The token does not name a company. Disconnect and connect again." };
  }
  const { sub: userId, azp: clientId, org_id: orgId } = parsed.data;

  const role = await currentRole(db, userId, orgId);
  if (!role) {
    return { ok: false, reason: "You are no longer a member of the company this connection was made for." };
  }
  return { ok: true, identity: { userId, orgId, role, clientId } };
}

export interface CompanyMember {
  name: string;
  email: string;
  role: string;
  joinedAt: string;
}

/** Members of one company. The company ID always comes from the caller's identity. */
export async function listCompanyMembers(db: D1Database, orgId: string): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
         FROM "member" m JOIN "user" u ON u."id" = m."userId"
        WHERE m."organizationId" = ?1
        ORDER BY m."createdAt"`,
    )
    .bind(orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
  return results.map((row) => ({
    name: row.name,
    email: row.email,
    role: row.role,
    joinedAt: toIso(row.joinedAt),
  }));
}

export async function companyName(db: D1Database, orgId: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT "name" FROM "organization" WHERE "id" = ?1`)
    .bind(orgId)
    .first<{ name: string }>();
  return row?.name ?? null;
}

export async function userName(db: D1Database, userId: string): Promise<{ name: string; email: string } | null> {
  return db
    .prepare(`SELECT "name", "email" FROM "user" WHERE "id" = ?1`)
    .bind(userId)
    .first<{ name: string; email: string }>();
}

// The Kysely SQLite adapter stores dates as ISO text or epoch numbers depending on the driver.
function toIso(value: string | number): string {
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/**
 * The user's role in the company right now, from the membership table, or null
 * if they are not a member. Requests check it once; background work (step 12 on)
 * checks it again right before each write, because the user may have been
 * removed or demoted since the work was started.
 */
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  // Better Auth stores several roles as a comma-separated list. Admin wins if present.
  const roles = row.role.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}
