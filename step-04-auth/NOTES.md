# Step 04: Auth with Better Auth, Companies and Roles

Live MCP URL: https://learn-mcp-step-04.saqibshabbir.workers.dev/mcp

Defence video: (link added after recording)

## What I built

The step 03 notes server now sits behind OAuth. Nobody can call `/mcp` without a token, and every note belongs to one user in one company.

- **Auth server:** Better Auth on the same Worker, with Cloudflare D1 as its database. Plugins: `mcp()` from `@better-auth/mcp` (the OAuth server), `cimd()` for Client ID Metadata Documents, `jwt()` for signed tokens, and `organization()` for companies and roles.
- **Sign-up gives you a company.** A new user gets a personal company and is its admin. If someone belongs to more than one company, the connect flow asks which one to use, and that choice is sealed into the token as `org_id`.
- **Protected endpoint:** a request without a token gets `401` with `WWW-Authenticate: Bearer resource_metadata="..."`, which is how Claude and ChatGPT find the sign-in server.
- **Per-user notes:** every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and listing only reads that prefix. The IDs come from the verified token, never from a tool argument.
- **New tools:** `who_am_i` (name, email, company, role) and `list_company_members`, which is admin-only and returns a clear `Forbidden (403)` error for members.
- **Sign-in pages:** `/login`, `/select-company` and `/consent`, served by the Worker as plain HTML. I took the layout from two shadcn/ui blocks on 21st.dev (the blocks.so sign-in card and Supabase's OAuth consent card) and rebuilt them without React, so the Worker ships no front-end bundle.

## How a request is checked

1. `requireMcpAuth` verifies the JWT (signature, issuer, audience = this server's `/mcp`, expiry).
2. I read `sub` (user) and `org_id` (company) from the verified claims.
3. I look up the user's membership in that company in D1 **on every request**. No row means a `403` JSON-RPC error. The role comes from this row, not from the token.
4. Only then does the MCP handler run, with the identity passed in `authInfo.extra`.

Because of step 3, removing someone from a company or demoting an admin takes effect on their next call, even though their token is still valid. I have a test for both cases.

## Which registration method each client uses

- **ChatGPT** uses a **Client ID Metadata Document**. Its client ID is `https://chatgpt.com/oauth/client.json`, and my server fetches that document to learn ChatGPT's name, redirect URI and logo. I saw this in the ChatGPT "Advanced OAuth settings" panel and in the `oauthClient` table in D1.
- **Claude** also uses a **Client ID Metadata Document**. Its client ID is `https://claude.ai/oauth/mcp-oauth-client-metadata`. The "Add custom connector" dialog showed "Claude's OAuth client (CIMD)", and D1 has the same row.

Dynamic Client Registration stays on only as the fallback the spec still allows. CIMD is better because the client's identity is tied to a domain it controls, so the consent page can trust the name and logo. On the consent page I show the app's logo only for CIMD clients: first the `logo_uri` from its document (ChatGPT sends the OpenAI logo), and if there is none, the `apple-touch-icon.png` or `favicon.ico` from the domain that hosts its client ID (Claude's document has no logo, so this gives the Claude icon). A client that registered itself gets only an initial, because anyone could claim any logo.

## Security decisions

- **CIMD fetcher.** Better Auth's default fetcher uses `node:dns`, which Workers do not have, so I wrote my own. It allows only HTTPS GET and HEAD to public hosts, refuses redirects (301, 302, 303, 307, 308), lets `304 Not Modified` through (the plugin revalidates with `If-None-Match`), and gives up after 5 seconds. Each case has a test.
- **Password guessing.** Sign-in is limited to 5 tries a minute per IP, and sign-up to 10 an hour. The counters live in D1, not in Worker memory, because each Worker copy has its own memory and an attacker could spread guesses across copies. The IP comes from `cf-connecting-ip`.
- **Pages.** Each page has a nonce-based CSP, `frame-ancestors 'none'` (so the consent button cannot be clickjacked), `no-store` and `no-referrer`. Every value from the URL or the server goes in with `textContent`. Only the consent page may load an image, and only over HTTPS, for the app's logo.
- **Secrets.** `BETTER_AUTH_SECRET` is set with `wrangler secret put`. Locally it lives in a git-ignored `.dev.vars`; only `.dev.vars.example` is committed.
- **Discovery.** Protected-resource metadata is at `/.well-known/oauth-protected-resource/mcp`. Authorization-server metadata is at `/.well-known/oauth-authorization-server/api/auth`, and also at the root path for clients that look there.

## Problems I hit

- **`ZodLazy is not a constructor` on deploy.** Some packages import `zod` and others `zod/v4`, and esbuild bundled them as two copies. I added `"alias": { "zod/v4": "zod" }` to `wrangler.jsonc`.
- **`npx auth generate` was not an option on my setup**, so I wrote `scripts/generate-auth-schema.ts`. It builds the same auth config against an empty in-memory SQLite database and writes the SQL Better Auth needs. I compare it with `migrations/` after changing a plugin and add a numbered migration for anything new (`0002_rate_limit.sql` came from this).
- **The active company was empty right after sign-up**, because Better Auth creates the session before my hook creates the personal company. Instead of relying on the session, the flow now uses the only company when there is one and asks when there are several.

## SSO and Enterprise-Managed Authorization

I did not build the optional SSO part, because it needs an outside identity provider account. This is how I understand the two.

**SSO** changes *how a person proves who they are*. With `@better-auth/sso`, a company links its Okta or Entra ID, and its staff sign in with their work account instead of a Stockroom password. But each person still goes through the connector's OAuth flow and still clicks the consent page. SSO only replaces the password step.

**Enterprise-Managed Authorization** changes *who decides*. The company's identity provider decides, once and for everyone, which employees may use the connector. The AI app gets an **ID-JAG** (Identity Assertion JWT Authorization Grant) from the identity provider and trades it at my token endpoint for a normal access token. No employee sees a consent page.

To accept an ID-JAG, my auth server would need to:

1. Accept the token-exchange grant at `/api/auth/oauth2/token`.
2. Check the ID-JAG's signature against the identity provider's published keys (its JWKS), and check the issuer, the audience (my auth server), and the expiry.
3. Find which company trusts that issuer, so one company's identity provider can never vouch for another company's users.
4. Map the subject (and the email, for existing accounts) to a user, and check they are a member of that company.
5. Issue my own access token with `org_id` set, just like the normal flow.

Better Auth 1.7.30 does not support ID-JAG yet. It has a hook for custom grants (`grants` in the OAuth provider options), so it could be built on that later, but the README says to build it only if Better Auth supports it, so I left it out.

## Tests

31 tests pass with `npm test` (Vitest in the Workers runtime, with D1 migrations applied before each run). They cover the 401 challenge, a bad token, both metadata documents, the full sign-up, consent and token flow, cross-user isolation, the KV key format, admin against member, choosing a company, demotion and removal taking effect at once, the sign-in rate limit, the page security headers, and every CIMD fetcher rule.

## Tested in Claude and ChatGPT

- **ChatGPT:** I added the server as a custom MCP server, created my account on the Stockroom sign-in page and allowed access. `who_am_i` showed my name, email, "Saqib Bin Shabbir's company" and the Admin role. `create_note` saved a note and `list_notes` returned only my note (`chatgpt.png`).
- **Claude:** I added a custom connector with the `/mcp` URL. Claude found OAuth and chose CIMD on its own. I signed in with the same account and allowed access. `who_am_i` showed the same user, company and Admin role, `create_note` saved a Lahore Traders note, and `list_notes` returned both of my notes, including the one I saved from ChatGPT, because both clients act for the same user in the same company (`claude.png`).

## Reflection

- **What I learned:** an MCP server is also an OAuth protected resource, and the company a user works in must come from the verified token and a fresh database check, never from what the model sends.
- **What was hard:** the order of things inside Better Auth's sign-up (the session exists before my hook makes the company), and the two copies of Zod. I got past both by reading the library's code and testing each step on its own.
- **What I will learn next on my own:** Enterprise-Managed Authorization in practice, by setting up an Okta developer account and following an ID-JAG from the identity provider to my token endpoint.
