import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

type ToolReply = {
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    // any: the tests read several different result shapes from the same field.
    structuredContent?: Record<string, any>;
    tools?: { name: string; annotations?: Record<string, boolean> }[];
  };
  error?: { code: number; message: string };
};

let nextId = 1;

/** Sends one JSON-RPC request to /mcp the way a 2026-07-28 client does. */
async function mcp(method: string, params: Record<string, unknown> = {}): Promise<ToolReply> {
  const id = nextId++;
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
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
  const json = raw.startsWith("{") ? raw : raw.replace(/^[\s\S]*?data: /, "");
  return JSON.parse(json) as ToolReply;
}

const call = (name: string, args: Record<string, unknown>) => mcp("tools/call", { name, arguments: args });

describe("notes tools", () => {
  it("lists exactly the four notes tools with correct annotations", async () => {
    const reply = await mcp("tools/list");
    const tools = Object.fromEntries((reply.result?.tools ?? []).map((t) => [t.name, t.annotations]));
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    expect(tools.list_notes?.readOnlyHint).toBe(true);
    expect(tools.get_note?.readOnlyHint).toBe(true);
    expect(tools.create_note?.readOnlyHint).toBe(false);
    expect(tools.create_note?.destructiveHint).toBe(false);
    expect(tools.delete_note?.destructiveHint).toBe(true);
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await call("create_note", {
      account: "Karachi Foods",
      text: "Called Ali, wants the new price list by Friday.",
      followUpOn: "2026-12-18",
    });
    expect(created.result?.isError).toBeFalsy();
    const note = created.result?.structuredContent;
    expect(note?.account).toBe("Karachi Foods");
    expect(note?.followUpOn).toBe("2026-12-18");

    const read = await call("get_note", { id: note?.id });
    expect(read.result?.structuredContent).toEqual(note);

    const listed = await call("list_notes", { account: "karachi foods" });
    const ids = listed.result?.structuredContent?.notes.map((n: { id: string }) => n.id);
    expect(ids).toContain(note?.id);

    const deleted = await call("delete_note", { id: note?.id });
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id: note?.id });

    const again = await call("get_note", { id: note?.id });
    expect(again.result?.isError).toBe(true);
    expect(again.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("filters by account and pages with nextCursor", async () => {
    for (let i = 0; i < 3; i++) {
      await call("create_note", { account: "Lahore Traders", text: `Visit ${i + 1}` });
    }
    await call("create_note", { account: "Other Co", text: "Not part of the filter" });

    const first = await call("list_notes", { account: "Lahore Traders", limit: 2 });
    const firstPage = first.result?.structuredContent;
    expect(firstPage?.notes).toHaveLength(2);
    expect(firstPage?.nextCursor).toBeTypeOf("string");

    const second = await call("list_notes", { account: "Lahore Traders", limit: 2, cursor: firstPage?.nextCursor });
    const all = [...firstPage?.notes, ...second.result?.structuredContent?.notes];
    expect(new Set(all.map((n: { id: string }) => n.id)).size).toBe(3);
    expect(all.every((n: { account: string }) => n.account === "Lahore Traders")).toBe(true);
  });

  it("returns recoverable errors for bad input and unknown notes", async () => {
    const empty = await call("create_note", { account: "", text: "x" });
    expect(empty.result?.isError).toBe(true);

    const badDate = await call("create_note", { account: "A", text: "x", followUpOn: "next Friday" });
    expect(badDate.result?.isError).toBe(true);

    const badId = await call("get_note", { id: "not-a-uuid" });
    expect(badId.result?.isError).toBe(true);

    const missing = await call("delete_note", { id: crypto.randomUUID() });
    expect(missing.result?.isError).toBe(true);
    expect(missing.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("keeps no state in memory: 20 concurrent creates each get their own note", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);
    const replies = await Promise.all(accounts.map((account) => call("create_note", { account, text: account })));
    const notes = replies.map((r) => r.result?.structuredContent);
    notes.forEach((note, i) => expect(note?.account).toBe(accounts[i]));
    expect(new Set(notes.map((n) => n?.id)).size).toBe(20);

    const reads = await Promise.all(notes.map((n) => call("get_note", { id: n?.id })));
    reads.forEach((r, i) => expect(r.result?.structuredContent?.text).toBe(accounts[i]));
  });
});
