import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { registerNotePrompts } from "./notes/prompts";
import { registerNoteResources } from "./notes/resources";
import { NotesStore } from "./notes/store";
import { registerNotesTools, type NotesChangeListener } from "./notes/tools";

const SERVER_INFO = { name: "learn-mcp-step-03", version: "1.0.0" };

/**
 * Builds a fresh server for one request. The notes themselves live in KV, so
 * nothing a tool needs is kept in the Worker's memory between requests.
 */
function buildServer(): McpServer {
  const server = new McpServer(SERVER_INFO, {
    instructions:
      "Stockroom account notes for sales reps. Use the tools to save, find, read and delete notes about customer accounts. Each note is also a note://{id} resource.",
  });
  const store = new NotesStore(env.NOTES);
  registerNotesTools(server, store, changeListener);
  registerNoteResources(server, store);
  registerNotePrompts(server);
  return server;
}

// Created once when the Worker starts. It holds no request data.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

/**
 * Tells clients the note resources changed. The notifier only reaches
 * subscriptions/listen streams open on this same Worker copy, because the
 * handler's default event bus is in memory. That is enough for this step: a
 * client that misses it still sees the change the next time it lists. A
 * shared bus (for example a Durable Object) would reach every copy.
 */
const changeListener: NotesChangeListener = {
  notesChanged(noteUri) {
    mcpHandler.notify.resourcesChanged();
    mcpHandler.notify.resourceUpdated(noteUri);
  },
};

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, workerEnv, ctx);
    }
    if (pathname === "/") {
      return new Response("learn-mcp-step-03 is running. The MCP endpoint is /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
