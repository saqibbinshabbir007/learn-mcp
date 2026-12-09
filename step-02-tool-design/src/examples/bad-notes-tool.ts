import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * A deliberately badly designed notes tool, kept only for the comparison in
 * TOOL_DESIGN.md. It is never registered on the live server.
 *
 * What is wrong with it, on purpose:
 * - a vague name ("notes") that does not match how users ask for things
 * - no description, so the model has to guess what it does
 * - one tool for four jobs, switched by a free-text "action" string
 * - loose inputs: any string, no limits, no required fields
 * - plain text output, no structured content
 * - no annotations, so a host cannot tell that it can delete data
 * - errors thrown as exceptions instead of recoverable messages
 */
export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        data: z.string().optional(),
      }),
    },
    async ({ action, data }) => {
      if (action === "add") {
        const id = crypto.randomUUID();
        await kv.put(`note:${id}`, data ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "del") {
        await kv.delete(`note:${data}`);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "get") {
        const value = await kv.get(`note:${data}`);
        if (value === null) throw new Error("err");
        return { content: [{ type: "text", text: value }] };
      }
      throw new Error("bad action");
    },
  );
}
