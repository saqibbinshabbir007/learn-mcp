// npm run smoke:staging: a black-box check of a deployed environment, run by
// CI against staging before the production approval, and by hand after a
// release. It talks to the real Worker over HTTPS exactly as Claude and
// ChatGPT do, so it checks what the unit and integration tests cannot: the
// deployed config, secrets, bindings and the real D1, Neon, KV and Durable Objects.
//
// 1. Discovery: /mcp without a token is a 401 that points to the metadata.
// 2. Two new test users sign up (each gets a personal company), connect
//    through OAuth with PKCE, and call tools.
// 3. Tenant isolation: what one company writes (a supplier and a product
//    with a unique marker, a stock movement, a settings change) is invisible
//    to the other, the member lists and audit logs are separate, and the IDs differ.
//
// After a production release, SMOKE_ANONYMOUS_ONLY=1 runs only step 1, so no
// test users are created in production.
//
// Usage: SMOKE_URL=https://learn-mcp-step-21-staging.<sub>.workers.dev npm run smoke:staging
// The test users' passwords are random per run and never printed.
const BASE = (process.env.SMOKE_URL ?? "").replace(/\/+$/, "");
// https for a deployed environment; http://localhost only for trying the script against npm run dev.
if (!/^(https:\/\/|http:\/\/localhost:)/.test(BASE)) {
  console.error("smoke: set SMOKE_URL to the environment's https origin.");
  process.exit(2);
}
const REDIRECT_URI = "https://client.example.com/callback";
const SCOPES = "openid profile email offline_access stockroom:read stockroom:write";
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && detail ? `: ${detail}` : ""}`);
  if (!ok) failures++;
}

class Browser {
  private cookies = new Map<string, string>();
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    if (this.cookies.size) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await fetch(`${BASE}${path}`, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const i = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, i), pair!.slice(i + 1));
    }
    return response;
  }
  postJson(path: string, body: unknown) {
    return this.fetch(path, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
  }
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
function signedQuery(location: string): string {
  const params = new URL(location, BASE).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

async function person(label: string): Promise<{ token: string; email: string }> {
  const reg = await fetch(`${BASE}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Stockroom smoke test", redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  if (reg.status !== 201) throw new Error(`client registration returned ${reg.status}`);
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const browser = new Browser();
  const email = `smoke-${label}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const password = b64url(crypto.getRandomValues(new Uint8Array(18)));
  const signUp = await browser.postJson("/api/auth/sign-up/email", { name: `Smoke ${label}`, email, password });
  if (signUp.status !== 200) throw new Error(`sign-up returned ${signUp.status}`);

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT_URI, scope: SCOPES, state: "smoke", code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` });
  // A browser navigation gets a 302; Node's fetch sends sec-fetch-mode: cors, so
  // Better Auth answers 200 with the same URL in JSON instead.
  const authorize = await browser.fetch(`/api/auth/oauth2/authorize?${query}`);
  let location = authorize.headers.get("location") ?? ((await authorize.json().catch(() => ({}))) as { url?: string }).url ?? "";
  for (let step = 0; step < 5 && !location.startsWith(REDIRECT_URI); step++) {
    if (new URL(location, BASE).pathname !== "/consent") throw new Error(`unexpected page ${new URL(location, BASE).pathname}`);
    const consent = await browser.postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(location) });
    location = ((await consent.json()) as { url: string }).url;
  }
  const code = new URL(location).searchParams.get("code");
  if (!code) throw new Error("no authorization code");
  const token = await fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }),
  });
  if (token.status !== 200) throw new Error(`token exchange returned ${token.status}`);
  return { token: ((await token.json()) as { access_token: string }).access_token, email };
}

let nextId = 1;
// any: tool results of several shapes, checked field by field below.
async function tool(token: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const response = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": name },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  const text = await response.text();
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  if (json.error) throw new Error(`${name}: ${json.error.message}`);
  return json.result;
}

const anonymous = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
check("/mcp without a token is 401", anonymous.status === 401, String(anonymous.status));
check("the 401 points to the protected-resource metadata", /resource_metadata=/.test(anonymous.headers.get("www-authenticate") ?? ""));
const metadata = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
check("protected-resource metadata is served", metadata.ok);

if (process.env.SMOKE_ANONYMOUS_ONLY === "1") {
  console.log(failures ? `smoke: ${failures} check(s) failed.` : `smoke: discovery checks passed against ${new URL(BASE).host}.`);
  process.exit(failures ? 1 : 0);
}

const a = await person("a");
const b = await person("b");
const whoA = (await tool(a.token, "who_am_i")).structuredContent;
const whoB = (await tool(b.token, "who_am_i")).structuredContent;
check("each user is signed in to their own company", whoA?.email === a.email && whoB?.email === b.email && whoA?.company !== whoB?.company);

const marker = `smoke-${crypto.randomUUID().slice(0, 8)}`;
const sku = `SMK-${marker.slice(6).toUpperCase()}`;
await tool(a.token, "add_supplier", { name: `Smoke Supplier ${marker}` });
await tool(a.token, "add_product", { sku, name: `Smoke product ${marker}`, reorder_point: 1, reorder_qty: 5, supplier: `Smoke Supplier ${marker}`, unit_cost: 10, opening_stock: 3 });
await tool(a.token, "record_stock_movement", { sku, kind: "issue", quantity: 1, note: marker });
const seen = async (token: string) =>
  JSON.stringify([(await tool(token, "list_stock", { search: "Smoke product" })).structuredContent, (await tool(token, "list_suppliers")).structuredContent]);
const product = (await tool(a.token, "get_product", { sku })).structuredContent;
check("company A sees its own new product with the movement applied", product?.on_hand === 2 && (await seen(a.token)).includes(marker));
check("company B never sees company A's supplier or product", !(await seen(b.token)).includes(marker));
const guessed = await tool(b.token, "get_product", { sku });
check("company B cannot read company A's product by its SKU", guessed.isError === true && !JSON.stringify(guessed).includes(marker));

const before = JSON.stringify((await tool(b.token, "get_company_settings")).structuredContent);
await tool(a.token, "update_company_settings", { currency: "AED" });
const after = JSON.stringify((await tool(b.token, "get_company_settings")).structuredContent);
check("a settings change in company A leaves company B unchanged", before === after);

const membersB = JSON.stringify(await tool(b.token, "list_company_members"));
check("company B's members do not include company A's user", !membersB.includes(a.email));
const auditB = JSON.stringify(await tool(b.token, "list_audit_log", { limit: 100 }));
check("company B's audit log has none of company A's calls", !auditB.includes("add_supplier") && !auditB.includes("update_company_settings"));

if (failures) {
  console.log(`smoke: ${failures} check(s) failed against ${new URL(BASE).host}.`);
  process.exit(1);
}
console.log(`smoke: every check passed against ${new URL(BASE).host}.`);

export {};
