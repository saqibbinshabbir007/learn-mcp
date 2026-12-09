import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { Browser, ORIGIN, RESOURCE, connect, registerClient, signUp } from "./auth-flow";
import { call, mcp, mcpRaw } from "./mcp-client";
import { seedDemoData } from "./sales-db";

async function companiesOf(email: string): Promise<{ userId: string; orgId: string }> {
  const row = await env.DB.prepare(
    `SELECT u."id" AS userId, m."organizationId" AS orgId FROM "user" u JOIN "member" m ON m."userId" = u."id" WHERE u."email" = ?1`,
  )
    .bind(email)
    .first<{ userId: string; orgId: string }>();
  return row!;
}

describe("discovery and the 401 challenge", () => {
  it("answers /mcp without a token with 401 and points to the resource metadata", async () => {
    const response = await mcpRaw(null, "tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects a token that is not a valid JWT for this server", async () => {
    const response = await mcpRaw("not-a-real-token", "tools/list");
    expect(response.status).toBe(401);
  });

  it("publishes protected-resource metadata naming /mcp and its authorization server", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
    expect(metadata.resource).toBe(RESOURCE);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata with PKCE and both registration paths", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server/api/auth`);
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.code_challenge_methods_supported).toContain("S256");
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.client_id_metadata_document_supported).toBe(true);

    // The same document at the root path, for clients that look there.
    const root = await exports.default.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(((await root.json()) as Record<string, unknown>).issuer).toBe(`${ORIGIN}/api/auth`);
  });
});

describe("signed-in users and their companies", () => {
  let clientId: string;
  const aliceEmail = `alice-${crypto.randomUUID()}@example.com`;
  const bobEmail = `bob-${crypto.randomUUID()}@example.com`;
  let alice: Browser;
  let bob: Browser;
  let aliceToken: string;
  let bobToken: string;

  beforeAll(async () => {
    clientId = await registerClient();
    alice = new Browser();
    bob = new Browser();
    await signUp(alice, "Alice Khan", aliceEmail);
    await signUp(bob, "Bob Ahmed", bobEmail);
    aliceToken = (await connect(alice, clientId)).accessToken;
    bobToken = (await connect(bob, clientId)).accessToken;
  });

  it("gives each new user a personal company where they are admin", async () => {
    const reply = await call(aliceToken, "who_am_i");
    expect(reply.result?.structuredContent).toMatchObject({
      name: "Alice Khan",
      email: aliceEmail,
      company: "Alice Khan's company",
      role: "admin",
    });
  });

  it("shows each company only its own sales, chosen by the token and never by the model", async () => {
    // Alice's company gets the demo data; Bob's company has none.
    await seedDemoData((await companiesOf(aliceEmail)).orgId);

    const alices = await call(aliceToken, "answer_business_question", { question: "best_customers" });
    expect(alices.result?.structuredContent?.rows.length).toBeGreaterThan(0);

    const bobs = await call(bobToken, "answer_business_question", { question: "best_customers" });
    expect(bobs.result?.structuredContent?.rows).toEqual([]);

    // Bob cannot point a tool at Alice's company: no tool accepts a company or user.
    const listed = await mcp(bobToken, "tools/list");
    for (const tool of listed.result?.tools ?? []) {
      const properties = Object.keys((tool as { inputSchema?: { properties?: object } }).inputSchema?.properties ?? {});
      expect(properties.filter((name) => /org|company|tenant|user/i.test(name))).toEqual([]);
    }
    const sneaky = await call(bobToken, "answer_business_question", { question: "best_customers", org_id: (await companiesOf(aliceEmail)).orgId });
    expect(sneaky.result?.structuredContent?.rows ?? []).toEqual([]);
  });

  it("lets an admin list company members and refuses a member with a 403-style error", async () => {
    // Bob joins Alice's company as a member, then connects choosing that company.
    const aliceIds = await companiesOf(aliceEmail);
    const bobIds = await companiesOf(bobEmail);
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'member', ?4)`,
    )
      .bind(crypto.randomUUID(), aliceIds.orgId, bobIds.userId, new Date().toISOString())
      .run();

    const bobInAlicesCompany = await connect(bob, clientId, aliceIds.orgId);
    // Two companies, so Bob was asked to choose one before consenting.
    expect(bobInAlicesCompany.pages).toContain("/select-company");

    const who = await call(bobInAlicesCompany.accessToken, "who_am_i");
    expect(who.result?.structuredContent).toMatchObject({ company: "Alice Khan's company", role: "member" });

    const denied = await call(bobInAlicesCompany.accessToken, "list_company_members");
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toContain("Forbidden (403)");

    const allowed = await call(aliceToken, "list_company_members");
    const emails = (allowed.result?.structuredContent?.members ?? []).map((m: { email: string }) => m.email);
    expect(emails.sort()).toEqual([aliceEmail, bobEmail].sort());

    // Sales data belongs to the company: as a member of Alice's company Bob sees
    // its sales, while his own company's connection still sees none.
    const inAlices = await call(bobInAlicesCompany.accessToken, "answer_business_question", { question: "top_products" });
    expect(inAlices.result?.structuredContent?.rows.length).toBeGreaterThan(0);
    const inOwn = await call(bobToken, "answer_business_question", { question: "top_products" });
    expect(inOwn.result?.structuredContent?.rows).toEqual([]);
  });

  it("re-checks membership on every call, so a removed member loses access at once", async () => {
    const aliceIds = await companiesOf(aliceEmail);
    const carol = new Browser();
    const carolEmail = `carol-${crypto.randomUUID()}@example.com`;
    await signUp(carol, "Carol Raza", carolEmail);
    const carolIds = await companiesOf(carolEmail);
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?1, ?2, ?3, 'admin', ?4)`,
    )
      .bind(crypto.randomUUID(), aliceIds.orgId, carolIds.userId, new Date().toISOString())
      .run();
    const carolToken = (await connect(carol, clientId, aliceIds.orgId)).accessToken;
    expect((await call(carolToken, "list_company_members")).result?.isError).toBeFalsy();

    // Demotion takes effect on the next call, with the same token.
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(carolIds.userId, aliceIds.orgId)
      .run();
    expect((await call(carolToken, "list_company_members")).result?.isError).toBe(true);

    // Removal: the same token now gets 403 from /mcp.
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(carolIds.userId, aliceIds.orgId)
      .run();
    const response = await mcpRaw(carolToken, "tools/list");
    expect(response.status).toBe(403);
  });
});

describe("password guessing", () => {
  it("rate-limits sign-in attempts from one IP address", async () => {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 7; attempt++) {
      const response = await exports.default.fetch(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password-123" }),
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 5).every((status) => status === 401)).toBe(true);
    expect(statuses).toContain(429);
  });
});

describe("sign-in pages", () => {
  it("serves the login page with a strict content security policy", async () => {
    const response = await exports.default.fetch(`${ORIGIN}/login`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[^']+'/);
  });
});
