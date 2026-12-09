import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { NotesStore } from "./notes/store";
import { registerNotesTools } from "./notes/tools";

const SERVER_INFO = { name: "learn-mcp-step-02", version: "1.0.0" };

/**
 * Builds a fresh server for one request. The notes themselves live in KV, so
 * nothing a tool needs is kept in the Worker's memory between requests.
 */
function buildServer(): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Stockroom account notes for sales reps. Use these tools to save, find, read and delete notes about customer accounts.",
  });
  registerNotesTools(server, new NotesStore(env.NOTES));
  return server;
}

// Created once when the Worker starts. It holds no request data.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, workerEnv, ctx);
    }
    if (pathname === "/") {
      return new Response("learn-mcp-step-02 is running. The MCP endpoint is /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
