import { span } from "../observability/trace";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantEnvelope, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { IMPORT_COLUMNS, MAX_IMPORT_CHARS, MAX_IMPORT_ROWS, readImport } from "./csv";
import { getImport, IMPORT_SQL, ROWS_PER_MESSAGE, type ImportMessage } from "./imports";

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function failure(tool: string, error: unknown, requestId: string, text: string): CallToolResult {
  console.error(JSON.stringify({ event: "tool_error", tool, requestId, kind: (error as Error)?.name ?? "unknown" }));
  return fail(text);
}

const StatusOutput = z.object({
  import_id: z.string(),
  status: z.enum(["running", "finished", "refused"]),
  finished: z.boolean(),
  total_rows: z.number(),
  rows_done: z.number(),
  rows_failed: z.number(),
  rows_pending: z.number(),
  refused_reason: z.string().nullable(),
  failure_summary: z.array(z.object({ reason: z.string(), rows: z.number() })),
  failed_rows: z.array(z.object({ row: z.number(), error: z.string() })),
  started_at: z.string(),
  finished_at: z.string().nullable(),
});

/** Failed rows listed in full, at most; the rest are summarized by reason. */
const FAILED_ROWS_SHOWN = 10;

export function registerImportTools(server: McpServer, ctx: TenantContext, db: TenantDb, queue: Queue<ImportMessage>): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from CSV (admins only)",
      description:
        `Imports many orders at once from CSV text, in the background. The first line must be the header ${IMPORT_COLUMNS.join(",")}; ` +
        "each following line is one order of one product (order_date YYYY-MM-DD, the customer's email, the product's exact catalog name, a whole quantity). " +
        `At most ${MAX_IMPORT_ROWS} rows and ${MAX_IMPORT_CHARS} characters. It returns an import ID at once; ` +
        "rows are checked and added over the next seconds, so call get_import_status with that ID to see rows done, rows failed and why. " +
        "Confirm with the user before calling it, because it creates real orders. Only admins may use it; for members it returns a permission error, so do not retry.",
      inputSchema: z.object({
        csv: z.string().min(1).max(MAX_IMPORT_CHARS).describe("The CSV text, header line first."),
      }),
      outputSchema: z.object({ import_id: z.string(), total_rows: z.number(), messages: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ csv }) => {
      if (ctx.role !== "admin") return fail("Only company admins can import orders. Ask an admin of your company to do it.");
      const read = readImport(csv);
      if ("problem" in read) return fail(read.problem);

      let importId: string;
      try {
        importId = await db.write(
          async (q) => (await q.query<{ import_id: string }>(IMPORT_SQL.INSERT_IMPORT_SQL, [ctx.orgId, ctx.userId, read.rows.length])).rows[0]!.import_id,
        );
      } catch (error) {
        return failure("bulk_import_orders", error, ctx.requestId, "The import could not be started just now. Nothing was imported. Try again in a moment.");
      }

      // Every message carries the tenant envelope; the consumer trusts it, never the CSV, for the company and user.
      const envelope = tenantEnvelope(ctx);
      const messages: MessageSendRequest<ImportMessage>[] = [];
      for (let i = 0; i < read.rows.length; i += ROWS_PER_MESSAGE) {
        messages.push({ body: { envelope, import_id: importId, rows: read.rows.slice(i, i + ROWS_PER_MESSAGE), ...(ctx.plan ? { plan: ctx.plan.code } : {}) }, contentType: "json" });
      }
      try {
        await span("queue.send", { "stockroom.queue": "order-imports", "stockroom.messages": messages.length, "stockroom.org_id": ctx.orgId }, () => queue.sendBatch(messages));
      } catch (error) {
        await db.write((q) => q.query(IMPORT_SQL.REFUSE_SQL, [ctx.orgId, importId, "Stopped: the rows could not be queued. Nothing was imported."])).catch(() => undefined);
        return failure("bulk_import_orders", error, ctx.requestId, "The rows could not be queued just now. Nothing was imported. Try again in a moment.");
      }
      return {
        content: [
          {
            type: "text",
            text: `Started import ${importId}: ${read.rows.length} row(s) queued in ${messages.length} batch(es). Check progress with get_import_status (import_id ${importId}).`,
          },
        ],
        structuredContent: { import_id: importId, total_rows: read.rows.length, messages: messages.length },
      };
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Shows how one of your order imports is going: rows done, rows failed (with reasons, the first few in full and the rest grouped), rows still pending, and whether it is finished. " +
        "Leave out import_id for your most recent import. Only your own imports in this company are visible.",
      inputSchema: z.object({ import_id: z.string().uuid().optional().describe("The ID bulk_import_orders returned.") }),
      outputSchema: StatusOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ import_id }) => {
      try {
        const status = await db.read(async (q) => {
          const id = import_id ?? (await q.query<{ import_id: string }>(IMPORT_SQL.RECENT_IMPORTS_SQL, [ctx.orgId, ctx.userId])).rows[0]?.import_id;
          if (!id) return null;
          const record = await getImport(q, ctx.orgId, id);
          // Someone else's import in the same company is treated as not found.
          if (!record || record.started_by !== ctx.userId) return null;
          const counts = (await q.query<{ done: number; failed: number }>(IMPORT_SQL.COUNTS_SQL, [ctx.orgId, id])).rows[0]!;
          const failedRows = (await q.query<{ row_no: number; error: string }>(IMPORT_SQL.FAILURES_SQL, [ctx.orgId, id, FAILED_ROWS_SHOWN])).rows;
          const summary = (await q.query<{ reason: string; rows: number }>(IMPORT_SQL.FAILURE_REASONS_SQL, [ctx.orgId, id])).rows;
          return {
            import_id: record.import_id,
            status: record.status,
            finished: record.status !== "running",
            total_rows: record.total_rows,
            rows_done: counts.done,
            rows_failed: counts.failed,
            rows_pending: Math.max(0, record.total_rows - counts.done - counts.failed),
            refused_reason: record.refused_reason,
            failure_summary: summary,
            failed_rows: failedRows.map((r) => ({ row: r.row_no, error: r.error })),
            started_at: record.created_at,
            finished_at: record.finished_at,
          };
        });
        if (!status) {
          return fail(import_id ? "No import with that ID among your imports in this company." : "You have not started an import in this company yet.");
        }
        const state =
          status.status === "refused"
            ? `stopped (${status.refused_reason})`
            : status.finished
              ? "finished"
              : `running, ${status.rows_pending} row(s) pending; check again in a few seconds`;
        // The reasons go in the text too: some clients show the model only the text, not structuredContent.
        const failures = status.failed_rows.map((r) => `row ${r.row}: ${r.error}`).join("; ");
        const grouped = status.failure_summary.map((s) => `${s.reason} (${s.rows})`).join("; ");
        const more =
          status.rows_failed > status.failed_rows.length
            ? ` The first ${status.failed_rows.length} failures: ${failures}. All failures by reason: ${grouped}.`
            : failures
              ? ` Failed rows: ${failures}.`
              : "";
        return {
          content: [{ type: "text", text: `Import ${status.import_id}: ${state}. ${status.rows_done} done, ${status.rows_failed} failed of ${status.total_rows}.${more}` }],
          structuredContent: status,
        };
      } catch (error) {
        return failure("get_import_status", error, ctx.requestId, "The import status could not be read just now. Try again in a moment.");
      }
    },
  );
}
