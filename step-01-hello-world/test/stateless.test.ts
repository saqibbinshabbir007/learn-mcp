import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/** Sends one JSON-RPC request to /mcp the way a 2026-07-28 client does. */
async function mcpCall(id: number, method: string, params: Record<string, unknown>) {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // The handler checks the Host header (DNS-rebinding protection), so send it like a real client does.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // 2026-07-28 clients repeat the tool name in a header; the server rejects a mismatch.
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  const raw = await response.text();
  // The handler may answer as plain JSON or as one server-sent event.
  const json = raw.startsWith("{") ? raw : raw.replace(/^[\s\S]*?data: /, "");
  return JSON.parse(json) as {
    id: number;
    result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
    error?: unknown;
  };
}

describe("learn-mcp-step-01", () => {
  it("lists both tools", async () => {
    const reply = await mcpCall(1, "tools/list", {});
    const names = (reply.result as unknown as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(names.sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps no state between 20 concurrent greet calls", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);
    const replies = await Promise.all(
      names.map((name, i) => mcpCall(100 + i, "tools/call", { name: "greet", arguments: { name } })),
    );
    replies.forEach((reply, i) => {
      expect(reply.id).toBe(100 + i);
      expect(reply.result?.structuredContent?.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const reply = await mcpCall(2, "tools/call", {
      name: "get_time",
      arguments: { timezone: "Mars/Base" },
    });
    expect(reply.result?.isError).toBe(true);
  });

  it("rejects an empty name with a validation error", async () => {
    const reply = await mcpCall(3, "tools/call", { name: "greet", arguments: { name: "" } });
    expect(reply.result?.isError).toBe(true);
  });
});
