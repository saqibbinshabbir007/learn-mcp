import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { registerAccountTools } from "./account/tools";
import { AUTH_BASE_PATH, MCP_PATH, createAuth, mcpResource, type Auth } from "./auth/auth";
import { fetchClientMetadataResource } from "./auth/cimd-fetch";
import { resolveIdentity, type Identity } from "./auth/identity";
import { consentPage, loginPage, selectCompanyPage } from "./auth/pages";
import { registerNotePrompts } from "./notes/prompts";
import { registerNoteResources } from "./notes/resources";
import { NotesStore } from "./notes/store";
import { registerNotesTools, type NotesChangeListener } from "./notes/tools";

const SERVER_INFO = { name: "learn-mcp-step-04", version: "1.0.0" };

/**
 * Builds a fresh server for one request, for one caller. The identity was put
 * on the request by the /mcp guard below after the token was verified, so a
 * server is never built without knowing who is calling.
 */
function buildServer(ctx: McpRequestContext): McpServer {
  const identity = ctx.authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("buildServer called without a verified identity");

  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Stockroom account notes for sales reps. Each signed-in user has their own notes inside their company. " +
      "Use the tools to save, find, read and delete the user's notes; each note is also a note://{id} resource. " +
      "who_am_i shows the account and company in use.",
  });
  const store = new NotesStore(env.NOTES, { orgId: identity.orgId, userId: identity.userId });
  registerNotesTools(server, store, changeListener);
  registerNoteResources(server, store);
  registerNotePrompts(server);
  registerAccountTools(server, env.DB, identity);
  return server;
}

// Created once when the Worker starts. It holds no request or user data.
const mcpHandler = createMcpHandler(buildServer, { route: MCP_PATH });

/**
 * Tells listening clients that the list of resources changed. It carries no
 * note data, so it is safe to send on the shared in-memory bus. Per-note
 * resourceUpdated events are not sent, because that bus is not scoped to a
 * user and a note URI should not reach other people's streams.
 */
const changeListener: NotesChangeListener = {
  notesChanged() {
    mcpHandler.notify.resourcesChanged();
  },
};

// The auth instance holds configuration only. It is built on first use because
// it needs the secret, and reused by later requests on the same Worker copy.
let authInstance: Auth | undefined;
function getAuth(): Auth {
  authInstance ??= createAuth({
    database: env.DB,
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    fetchClientMetadataResource,
  });
  return authInstance;
}

/** Verifies the bearer token, resolves the caller, then hands the request to MCP. */
function protectedMcp(request: Request): Promise<Response> {
  const auth = getAuth();
  const guard = requireMcpAuth(
    auth,
    async (req, claims) => {
      const result = await resolveIdentity(env.DB, claims);
      if (!result.ok) {
        // A valid token whose user is not (or no longer) in the company: 403, not 401,
        // because signing in again with the same choice would not help.
        return Response.json(
          { jsonrpc: "2.0", error: { code: -32003, message: result.reason }, id: null },
          { status: 403 },
        );
      }
      const token = req.headers.get("authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return mcpHandler.fetch(req, {
        authInfo: {
          token,
          clientId: result.identity.clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          resource: new URL(mcpResource(env.BETTER_AUTH_URL)),
          extra: { identity: result.identity },
        },
      });
    },
    { resource: mcpResource(env.BETTER_AUTH_URL) },
  );
  return guard(request);
}

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      // CORS preflight carries no token; the MCP handler answers it.
      if (request.method === "OPTIONS") return mcpHandler.fetch(request);
      return protectedMcp(request);
    }

    // Some clients look for the authorization-server metadata at the root instead
    // of the issuer-path form. Serve the same document there too.
    if (pathname === "/.well-known/oauth-authorization-server") {
      return oauthProviderAuthServerMetadata(getAuth())(request);
    }
    if (pathname === `/.well-known/openid-configuration${AUTH_BASE_PATH}` || pathname === "/.well-known/openid-configuration") {
      return oauthProviderOpenIdConfigMetadata(getAuth())(request);
    }

    // Better Auth serves its API under /api/auth, and the discovery documents
    // clients read after a 401: /.well-known/oauth-protected-resource/mcp and
    // /.well-known/oauth-authorization-server/api/auth.
    if (pathname.startsWith(`${AUTH_BASE_PATH}/`) || pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }

    if (request.method === "GET") {
      if (pathname === "/login") return loginPage();
      if (pathname === "/select-company") return selectCompanyPage();
      if (pathname === "/consent") return consentPage();
      if (pathname === "/") {
        return new Response(
          "learn-mcp-step-04 is running. The MCP endpoint is /mcp and needs sign-in through Claude or ChatGPT.\n",
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
