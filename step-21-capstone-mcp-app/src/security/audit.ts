// The audit log (step 16): one row per tool call, in Neon under row-level
// security, append-only for the connector role. It records who called which
// tool, when, how it ended and how long it took. It never records arguments,
// results, tokens or personal data.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { span } from "../observability/trace";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";

export type Outcome = "ok" | "error" | "refused" | "rate_limited" | "input_required";

const INSERT_AUDIT_SQL = `
  INSERT INTO audit_log (org_id, user_id, client_id, tool, outcome, request_id, duration_ms) VALUES ($1, $2, $3, $4, $5, $6, $7)`;
const RECENT_AUDIT_SQL = `
  SELECT to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, user_id, tool, outcome, duration_ms
  FROM audit_log WHERE org_id = $1 AND ($2::text IS NULL OR tool = $2) ORDER BY at DESC, id DESC LIMIT $3`;
export const AUDIT_SQL = { INSERT_AUDIT_SQL, RECENT_AUDIT_SQL };

const REFUSAL = /Only company admins|Only managers|admins only|did not confirm|did not match|not yours|different request|cannot remove yourself/i;

/** How a call ended, from its result alone. */
export function outcomeOf(result: unknown): Outcome {
  const r = result as CallToolResult & { resultType?: string };
  if (r?.resultType === "input_required") return "input_required";
  if (!r?.isError) return "ok";
  const text = (r.content ?? []).map((c) => ("text" in c ? c.text : "")).join(" ");
  if (/Rate limit reached/.test(text)) return "rate_limited";
  return REFUSAL.test(text) ? "refused" : "error";
}

/**
 * Wraps every tool registered after this call so it writes one audit row.
 * Install it after limitWriteTools: the last wrapper runs first, so a call
 * refused by the rate limit is still recorded.
 */
export function auditTools(server: McpServer, ctx: TenantContext, db: TenantDb): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is generic over each tool's schemas; the wrapper passes the arguments through unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, handler: (...args: any[]) => any) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    register(name, config, async (...args: any[]) => {
      const started = Date.now();
      let outcome: Outcome = "error";
      let errorType: string | undefined;
      try {
        // The tool call is a span in the request's trace, and one structured log line (step 17).
        const result = await span<CallToolResult>(`tool ${name}`, { "mcp.tool": name, "stockroom.org_id": ctx.orgId, "stockroom.request_id": ctx.requestId }, async () => handler(...args));
        outcome = outcomeOf(result);
        return result;
      } catch (error) {
        errorType = (error as Error)?.name ?? "Error";
        throw error;
      } finally {
        console.log(
          JSON.stringify({
            event: "tool_call",
            tool: name,
            orgId: ctx.orgId,
            userId: ctx.userId,
            clientId: ctx.clientId,
            requestId: ctx.requestId,
            outcome,
            errorType,
            durationMs: Date.now() - started,
          }),
        );
        try {
          await db.write((q) => q.query(INSERT_AUDIT_SQL, [ctx.orgId, ctx.userId, ctx.clientId.slice(0, 200), name, outcome, ctx.requestId, Date.now() - started]));
        } catch (error) {
          // The call itself already ran; a lost audit row is logged, never turned into a failed call.
          console.error(JSON.stringify({ event: "audit_write_failed", orgId: ctx.orgId, requestId: ctx.requestId, tool: name, kind: (error as Error)?.name }));
        }
      }
    });
}

/** list_audit_log: admins read their own company's recent tool calls. */
export function registerAuditTool(server: McpServer, ctx: TenantContext, db: TenantDb): void {
  server.registerTool(
    "list_audit_log",
    {
      title: "Show the audit log (managers)",
      description:
        "Lists the most recent tool calls in this company: when, by which user ID, which tool and how it ended (ok, error, refused, rate_limited, input_required). " +
        "It holds no arguments or results. Only managers (company admins) may use it.",
      inputSchema: z.object({
        tool: z.string().regex(/^[a-z_]{1,64}$/).optional().describe("Only calls of this tool."),
        limit: z.number().int().min(1).max(100).optional().describe("At most this many rows (default 25)."),
      }),
      outputSchema: z.object({
        entries: z.array(z.object({ at: z.string(), user_id: z.string(), tool: z.string(), outcome: z.string(), duration_ms: z.number().nullable() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ tool, limit }) => {
      if (ctx.role !== "admin") return { isError: true, content: [{ type: "text", text: "Only managers (company admins) can read the audit log. Ask a manager of your company." }] };
      type Entry = { at: string; user_id: string; tool: string; outcome: string; duration_ms: number | null };
      const entries = await db.read(async (q) => (await q.query<Entry>(RECENT_AUDIT_SQL, [ctx.orgId, tool ?? null, limit ?? 25])).rows);
      const lines = entries.map((e) => `${e.at} ${e.tool} ${e.outcome} (${e.user_id === ctx.userId ? "you" : e.user_id})`);
      return { content: [{ type: "text", text: entries.length ? lines.join("\n") : "No tool calls recorded yet." }], structuredContent: { entries } };
    },
  );
}
