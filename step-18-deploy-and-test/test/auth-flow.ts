import { exports } from "cloudflare:workers";
import { expect } from "vitest";

/**
 * Runs the same OAuth flow Claude and ChatGPT run when a user adds the
 * connector, against the Worker itself: register a client, sign up, authorize
 * with PKCE, consent, exchange the code for a token bound to /mcp.
 */
export const ORIGIN = "http://localhost:8787";
export const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT_URI = "https://client.example.com/callback";

/** A tiny cookie jar for one browser session. */
export class Browser {
  private cookies = new Map<string, string>();

  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("origin", ORIGIN);
    if (this.cookies.size) {
      headers.set("cookie", [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "));
    }
    const response = await exports.default.fetch(`${ORIGIN}${path}`, { ...init, headers, redirect: "manual" });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const index = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, index), pair!.slice(index + 1));
    }
    return response;
  }

  postJson(path: string, body: unknown): Promise<Response> {
    return this.fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
  }
}

export async function registerClient(): Promise<string> {
  const response = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  // RFC 7591: a new client is 201 Created.
  expect(response.status, await response.clone().text()).toBe(201);
  const body = (await response.json()) as { client_id: string };
  return body.client_id;
}

export async function signUp(browser: Browser, name: string, email: string): Promise<void> {
  const response = await browser.postJson("/api/auth/sign-up/email", { name, email, password: "correct-horse-battery" });
  expect(response.status, await response.clone().text()).toBe(200);
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function signedQuery(location: string): string {
  const params = new URL(location, ORIGIN).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
  }
  return signed.toString();
}

export interface Connection {
  accessToken: string;
  /** Pages the user was sent through, for example ["/consent"]. */
  pages: string[];
}

/**
 * Authorizes a signed-in browser for the MCP resource. If the user belongs to
 * several companies, `chooseCompany` picks the one for this connection.
 */
export const ALL_SCOPES = "openid profile email offline_access stockroom:read stockroom:write";

export async function connect(browser: Browser, clientId: string, chooseCompany?: string, scope: string = ALL_SCOPES): Promise<Connection> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });

  const pages: string[] = [];
  let response = await browser.fetch(`/api/auth/oauth2/authorize?${query}`);
  let location = response.headers.get("location") ?? "";

  // The authorize endpoint redirects to our first page (or straight back to the client).
  expect(response.status, await response.clone().text()).toBe(302);

  for (let step = 0; step < 5 && !location.startsWith(REDIRECT_URI); step++) {
    const path = new URL(location, ORIGIN).pathname;
    pages.push(path);
    const oauthQuery = signedQuery(location);
    if (path === "/select-company") {
      expect(chooseCompany, "the flow asked for a company").toBeDefined();
      const active = await browser.postJson("/api/auth/organization/set-active", { organizationId: chooseCompany });
      expect(active.status, await active.clone().text()).toBe(200);
      response = await browser.postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery });
    } else if (path === "/consent") {
      response = await browser.postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: oauthQuery });
    } else {
      throw new Error(`Unexpected page ${location}`);
    }
    expect(response.status, await response.clone().text()).toBe(200);
    const next = (await response.json()) as { url: string };
    // Either the client's redirect URI with the code, or the next page to show.
    location = next.url;
  }

  const code = new URL(location).searchParams.get("code");
  expect(code, location).toBeTruthy();

  const token = await exports.default.fetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const body = (await token.json()) as { access_token: string };
  return { accessToken: body.access_token, pages };
}
