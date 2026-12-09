import { exports } from "cloudflare:workers";
import { expect } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

export type ToolReply = {
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    // any: the tests read several different result shapes from the same field.
    structuredContent?: Record<string, any>;
    tools?: { name: string; annotations?: Record<string, boolean> }[];
    resources?: { uri: string; name: string; title?: string }[];
    resourceTemplates?: { uriTemplate: string }[];
    contents?: { uri: string; mimeType?: string; text: string }[];
    prompts?: { name: string; arguments?: { name: string; required?: boolean }[] }[];
    messages?: { role: string; content: { type: string; text: string } }[];
    _meta?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
};

let nextId = 1;

/** Sends one JSON-RPC request to /mcp the way a 2026-07-28 client does. */
export async function mcpRaw(
  token: string | null,
  method: string,
  params: Record<string, unknown> = {},
  clientCapabilities: Record<string, unknown> = {},
): Promise<Response> {
  const id = nextId++;
  return exports.default.fetch("http://localhost:8787/mcp", {
    method: "POST",
    headers: {
      host: "localhost:8787",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // 2026-07-28 clients repeat the target in a header: the tool or prompt name, or the resource URI.
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      ...(typeof params.uri === "string" ? { "mcp-name": params.uri } : {}),
      // Task methods name the task (step 14).
      ...(typeof params.taskId === "string" ? { "mcp-name": params.taskId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

/** Sends one request with a token and returns the parsed JSON-RPC reply. */
export async function mcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  clientCapabilities: Record<string, unknown> = {},
): Promise<ToolReply> {
  const response = await mcpRaw(token, method, params, clientCapabilities);
  expect(response.status, await response.clone().text()).toBe(200);
  const raw = await response.text();
  const json = raw.startsWith("{") ? raw : raw.replace(/^[\s\S]*?data: /, "");
  return JSON.parse(json) as ToolReply;
}

export const call = (token: string, name: string, args: Record<string, unknown> = {}) =>
  mcp(token, "tools/call", { name, arguments: args });


/**
 * Calls a destructive tool through the two-call confirmation (step 16): the
 * first call returns a confirmation_token, the second sends it back with what
 * the user typed. A call that needs no confirmation returns the first reply.
 */
export async function confirmedCall(token: string, name: string, args: Record<string, unknown>, typed: string): Promise<ToolReply> {
  const first = await call(token, name, args);
  const sealed = first.result?.structuredContent?.confirmation_token;
  if (typeof sealed !== "string") return first;
  return call(token, name, { ...args, confirmation_token: sealed, confirm_text: typed });
}
