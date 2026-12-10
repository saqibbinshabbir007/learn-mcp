import { SUPPORTED_SCOPES } from "../security/scopes";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

export interface AuthSettings {
  /** The auth database: a D1 binding in the Worker, an in-memory SQLite file for the CLI. */
  database: D1Database | object;
  /** The Worker's public origin, for example https://learn-mcp-step-20.saqib-shabbir.workers.dev */
  baseURL: string;
  /** Signs sessions and the OAuth query. At least 32 random characters, kept as a Wrangler secret. */
  secret: string;
  fetchClientMetadataResource: ClientMetadataResourceFetch;
}

/** Where the auth routes live. Discovery documents stay at the root /.well-known paths. */
export const AUTH_BASE_PATH = "/api/auth";
export const MCP_PATH = "/mcp";

export function mcpResource(baseURL: string): string {
  return `${baseURL}${MCP_PATH}`;
}

/**
 * Builds the Better Auth instance. Each option is explained where it is set.
 * The instance holds configuration only: users, sessions, clients and tokens
 * all live in D1.
 */
export function createAuth(settings: AuthSettings) {
  const { baseURL } = settings;

  const auth = betterAuth({
    appName: "Stockroom notes",
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret: settings.secret,
    // Better Auth talks to a D1 binding directly through its Kysely adapter.
    database: settings.database as D1Database,

    // Email and password keeps this step self-contained. Company SSO is the
    // optional extra in this step and would sit beside it, not replace it.
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      autoSignIn: true,
    },

    // Slows down password guessing. The counters live in D1, because a Worker's
    // memory is per copy and would let an attacker spread guesses across copies.
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 3600, max: 10 },
      },
    },
    advanced: {
      // Cloudflare puts the caller's real IP in this header; rate limits key on it.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at /api/auth/jwks,
      // so /mcp can verify a token without a database round trip.
      jwt(),

      // Companies (tenants), members and roles. A user who creates a company is
      // its admin; everyone added later is a member unless an admin promotes them.
      organization({
        creatorRole: "admin",
        // Companies are created by the server (a personal one on sign-up), not by users at will.
        allowUserToCreateOrganization: false,
      }),

      // mcp() is the OAuth 2.1 authorization server for the MCP endpoint. It
      // binds every token to the /mcp resource (audience) and serves the
      // protected-resource metadata clients read after a 401.
      mcp({
        resource: mcpResource(baseURL),
        // Step 16: stockroom:read to use the server at all, stockroom:write to change data.
        scopes: [...SUPPORTED_SCOPES],
        loginPage: "/login",
        consentPage: "/consent",
        // Dynamic Client Registration is deprecated in the 2026-07-28 spec but
        // still allowed. It stays on only as the fallback for clients that do
        // not publish a Client ID Metadata Document yet.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // After sign-in, a user who belongs to more than one company picks the
        // one this connection is for. The choice becomes the token's company.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await listMemberships(settings.database as D1Database, user.id);
            if (isContinuation) {
              // The page says a choice was made; only trust it if the session really
              // points at one of this user's companies.
              const active = activeCompanyId(session);
              return !active || !memberships.includes(active);
            }
            // One company needs no choice. Several: ask every time, per connection.
            return memberships.length > 1;
          },
          // The consent, and every token issued under it, is tied to one company.
          consentReferenceId: async ({ user, session }) => {
            const memberships = await listMemberships(settings.database as D1Database, user.id);
            if (memberships.length === 1) return memberships[0];
            const active = activeCompanyId(session);
            if (active && memberships.includes(active)) return active;
            throw new Error("No company selected for this connection");
          },
        },

        // The company the user chose when connecting travels in the token as org_id.
        // The role is not put in the token: it is read from D1 on every request,
        // so a removal or demotion takes effect on the next call.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client ID is a URL to the client's own
      // description, which this server fetches and checks (MCP 2026-07-28 profile).
      cimd({
        fetchClientMetadataResource: settings.fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company from the start: a personal one they administer.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email.split("@")[0]}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

function activeCompanyId(session: Record<string, unknown>): string | undefined {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The IDs of the companies a user belongs to, oldest membership first. */
export async function listMemberships(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?1 ORDER BY "createdAt"`)
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}
