import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { tenantEnvelope, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { APPROVAL_EVENT, REPORT_SQL, ReportSummary, type Approval, type ReportParams } from "./reports";

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function failure(tool: string, error: unknown, requestId: string, text: string): CallToolResult {
  console.error(JSON.stringify({ event: "tool_error", tool, requestId, kind: (error as Error)?.name ?? "unknown" }));
  return fail(text);
}

type RunRow = {
  run_id: string;
  requested_by: string;
  year: number;
  status: "running" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";
  stage: string;
  summary: ReportSummary | null;
  approved_by: string | null;
  refused_reason: string | null;
  created_at: string;
  published_at: string | null;
};

const StatusOutput = z.object({
  run_id: z.string(),
  year: z.number(),
  status: z.enum(["running", "awaiting_approval", "published", "refused", "expired", "failed"]),
  stage: z.string(),
  error: z.string().nullable(),
  started_by_you: z.boolean(),
  summary: ReportSummary.nullable(),
  started_at: z.string(),
  published_at: z.string().nullable(),
});

const RunId = z.string().uuid().describe("The run ID start_sales_report returned.");

/**
 * Sales reports, built by the generate_sales_report Workflow. Every tool finds
 * the run in Neon first, under row-level security, so a run ID from another
 * company is simply not found and its Workflow instance is never touched.
 */
export function registerReportTools(server: McpServer, ctx: TenantContext, db: TenantDb, workflow: Workflow<ReportParams>): void {
  const findRun = (runId: string) => db.read(async (q) => (await q.query<RunRow>(REPORT_SQL.GET_RUN_SQL, [ctx.orgId, runId])).rows[0]);

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts building the company's sales report for one year in the background: totals by month, top products and top customers. " +
        "It returns a run ID at once; call get_report_status with it to follow the run. When the report is ready it waits for an admin to approve it with approve_report before it is published.",
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).optional().describe("The calendar year. Leave out for the current year.") }),
      outputSchema: z.object({ run_id: z.string(), year: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year }) => {
      const reportYear = year ?? new Date().getUTCFullYear();
      const runId = crypto.randomUUID();
      try {
        // Recorded first, under the company, so status and approval can check ownership before touching the instance.
        await db.write((q) => q.query(REPORT_SQL.INSERT_RUN_SQL, [ctx.orgId, runId, ctx.userId, reportYear]));
        await workflow.create({ id: runId, params: { envelope: tenantEnvelope(ctx), year: reportYear } });
      } catch (error) {
        await db.write((q) => q.query(REPORT_SQL.END_RUN_SQL, [ctx.orgId, runId, "failed", "The run could not be started."])).catch(() => undefined);
        return failure("start_sales_report", error, ctx.requestId, "The report could not be started just now. Try again in a moment.");
      }
      return {
        content: [{ type: "text", text: `Started the ${reportYear} sales report, run ${runId}. Check it with get_report_status; it usually takes a few seconds.` }],
        structuredContent: { run_id: runId, year: reportYear },
      };
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Shows a sales report run of this company: its status, the step it is on, any error, and the report itself once it is built. " +
        "Leave out run_id for the company's most recent run. Status awaiting_approval means an admin should call approve_report.",
      inputSchema: z.object({ run_id: RunId.optional() }),
      outputSchema: StatusOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      try {
        const id = run_id ?? (await db.read(async (q) => (await q.query<{ run_id: string }>(REPORT_SQL.LATEST_RUN_SQL, [ctx.orgId])).rows[0]?.run_id));
        const run = id ? await findRun(id) : undefined;
        if (!run) return fail(run_id ? "No sales report run with that ID in this company." : "This company has no sales report runs yet. Start one with start_sales_report.");

        let status = run.status;
        let error: string | null = run.refused_reason;
        if (status === "running" || status === "awaiting_approval") {
          // Our table says where the run got to; the instance says whether it has failed for good.
          const instance = await (await workflow.get(run.run_id)).status().catch(() => null);
          if (instance && (instance.status === "errored" || instance.status === "terminated")) {
            status = "failed";
            error = `A step failed after its retries: ${instance.error?.message ?? instance.status}`.slice(0, 300);
          }
        }
        const result = {
          run_id: run.run_id,
          year: run.year,
          status,
          stage: run.stage,
          error,
          started_by_you: run.requested_by === ctx.userId,
          summary: run.summary,
          started_at: run.created_at,
          published_at: run.published_at,
        };
        const headline = run.summary ? ` ${run.summary.orders} orders, revenue ${run.summary.revenue}.` : "";
        const next =
          status === "running"
            ? " Still building; check again in a few seconds."
            : status === "awaiting_approval"
              ? " Built and waiting for an admin to approve it with approve_report."
              : status === "published"
                ? " Published."
                : ` ${error ?? ""}`;
        return { content: [{ type: "text", text: `Report ${run.run_id} for ${run.year}: ${status} (${run.stage}).${headline}${next}` }], structuredContent: result };
      } catch (error) {
        return failure("get_report_status", error, ctx.requestId, "The report status could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report (admins only)",
      description:
        "Approves a built sales report of this company so its run publishes it. Use it only when the user, an admin, asks to approve. " +
        "The report must have status awaiting_approval (see get_report_status). For members it returns a permission error, so do not retry.",
      inputSchema: z.object({ run_id: RunId }),
      outputSchema: z.object({ run_id: z.string(), approved: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      if (ctx.role !== "admin") return fail("Only company admins can approve a report. Ask an admin of your company to do it.");
      try {
        const run = await findRun(run_id);
        if (!run) return fail("No sales report run with that ID in this company.");
        if (run.status !== "awaiting_approval") {
          return fail(
            run.status === "running"
              ? "The report is still being built. Check get_report_status and approve it once it is awaiting approval."
              : `This report is ${run.status}; there is nothing to approve.`,
          );
        }
        const payload: Approval = { approver_id: ctx.userId, request_id: ctx.requestId };
        await (await workflow.get(run.run_id)).sendEvent({ type: APPROVAL_EVENT, payload });
        return {
          content: [{ type: "text", text: `Approval sent for report ${run.run_id}. It publishes in a moment; check get_report_status.` }],
          structuredContent: { run_id: run.run_id, approved: true },
        };
      } catch (error) {
        return failure("approve_report", error, ctx.requestId, "The approval could not be sent just now. Try again in a moment.");
      }
    },
  );
}
