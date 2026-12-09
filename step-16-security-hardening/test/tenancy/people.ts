import { env } from "cloudflare:workers";
import { Browser, connect, registerClient, signUp } from "../auth-flow";

export interface Person {
  name: string;
  email: string;
  browser: Browser;
  clientId: string;
  /** Their personal company, created when they signed up. */
  orgId: string;
  /** A token for their personal company. */
  token: string;
}

/** Signs a new person up (which gives them a personal company where they are admin) and connects a client. */
export async function newPerson(name: string): Promise<Person> {
  const clientId = await registerClient();
  const browser = new Browser();
  const email = `${name.toLowerCase().replace(/\s+/g, ".")}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  await signUp(browser, name, email);
  const { accessToken } = await connect(browser, clientId);
  return { name, email, browser, clientId, orgId: await personalCompany(email), token: accessToken };
}

export async function personalCompany(email: string): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT m."organizationId" AS orgId FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?1 ORDER BY m."createdAt" LIMIT 1`,
  )
    .bind(email)
    .first<{ orgId: string }>();
  return row!.orgId;
}

/** Sets a person's role in a company directly in D1, as an admin screen elsewhere might. */
export async function setRole(email: string, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.DB.prepare(
    `UPDATE "member" SET "role" = ?3 WHERE "organizationId" = ?2 AND "userId" = (SELECT "id" FROM "user" WHERE "email" = ?1)`,
  )
    .bind(email, orgId, role)
    .run();
}
