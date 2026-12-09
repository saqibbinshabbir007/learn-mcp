import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const SERVER_INFO = { name: "learn-mcp-step-01", version: "1.0.0" };

const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});
const GreetOutput = z.object({ greeting: z.string() });

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('An IANA time zone such as "Asia/Karachi" or "Europe/London". Defaults to UTC.'),
});
const GetTimeOutput = z.object({
  timezone: z.string(),
  localTime: z.string(),
  isoUtc: z.string(),
});

/** Returns true when the runtime knows this IANA time zone name. */
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a fresh server for one request. Nothing created here outlives the
 * request, so two concurrent calls can never see each other's state.
 */
function buildServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "greet",
    {
      title: "Greet a person",
      description:
        "Greets one person by name. Use it when the user asks to say hello to someone or to greet them.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in a given IANA time zone, or in UTC if none is given. Use it when the user asks what time or date it is somewhere.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      if (!isValidTimeZone(zone)) {
        // A recoverable error: the model can read it and retry with a valid zone.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a known IANA time zone. Use a name like "Asia/Karachi", "America/New_York" or "UTC".`,
            },
          ],
        };
      }
      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone: zone, localTime, isoUtc: now.toISOString() };
      return {
        content: [{ type: "text", text: `${localTime} (${zone})` }],
        structuredContent: output,
      };
    },
  );

  return server;
}

// Created once when the Worker starts. It holds no request data: it only calls
// buildServer() for each request it receives.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    if (pathname === "/") {
      return new Response("learn-mcp-step-01 is running. The MCP endpoint is /mcp.\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not found\n", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
