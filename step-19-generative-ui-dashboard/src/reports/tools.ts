import { span } from "../observability/trace";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { widgetMeta } from "../ui/widgets";
import { APPROVAL_EVENT, CONFIRM_ABOVE_DAYS, daysBetween, MAX_RANGE_DAYS, REPORT_SQL, ReportSummary, type Approval, type ReportParams } from "./reports";
import { findRun, liveStatus, startRun } from "./runs";
import { clientSupportsTasks, POLL_INTERVAL_MS, TASK_TTL_MS } from "./tasks";

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function failure(tool: string, error: unknown, requestId: string, text: string): CallToolResult {
  console.error(JSON.stringify({ event: "tool_error", tool, requestId, kind: (error as Error)?.name ?? "unknown" }));
  return fail(text);
}

const STATUSES = ["running", "awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"] as const;

const StatusOutput = z.object({
  run_id: z.string(),
  from: z.string(),
  to: z.string(),
  status: z.enum(STATUSES),
  stage: z.string(),
  error: z.string().nullable(),
  started_by_you: z.boolean(),
  summary: ReportSummary.nullable(),
  started_at: z.string(),
  published_at: z.string().nullable(),
});

const RunId = z.string().uuid().describe("The run ID (also the task ID) the report tools returned.");
const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Not a real date");

const currentYear = () => new Date().getUTCFullYear();

/**
 * Sales reports, built by the generate_sales_report Workflow. Every tool finds
 * the run in Neon first, under row-level security, so a run ID from another
 * company is simply not found and its Workflow instance is never touched.
 */
export function registerReportTools(server: McpServer, ctx: TenantContext, db: TenantDb, workflow: Workflow<ReportParams>): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Build a sales report (task)",
      description:
        "Builds the company's sales report for a date range in the background: totals by month, top products and top customers. " +
        "In clients that support MCP Tasks it returns a task, which shows progress, may ask the user to confirm a range longer than a year, and ends with the report. " +
        "In other clients it returns a run ID to follow with get_report_status; for a range longer than a year it first asks you to confirm the size with the user " +
        "and call again with confirmed_size: true. When the report is built, an admin approves it with approve_report before it is published.",
      inputSchema: z.object({
        from: IsoDate.optional().describe("First day, YYYY-MM-DD. Leave out for 1 January of this year."),
        to: IsoDate.optional().describe("Last day, YYYY-MM-DD. Leave out for 31 December of the from year."),
        confirmed_size: z.boolean().optional().describe("Only for clients without Tasks: the user has confirmed a range longer than a year."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta("taskStatus"),
    },
    async ({ from, to, confirmed_size }, requestCtx) => {
      const start = from ?? `${currentYear()}-01-01`;
      const end = to ?? `${start.slice(0, 4)}-12-31`;
      if (end < start) return fail(`The range ends (${end}) before it starts (${start}).`);
      if (daysBetween(start, end) > MAX_RANGE_DAYS) return fail("A report can cover at most ten years. Choose a shorter range.");
      const tasks = clientSupportsTasks(requestCtx);
      const large = daysBetween(start, end) > CONFIRM_ABOVE_DAYS;
      // Without Tasks there is no input_required, so a large range uses the plain two-call confirmation instead.
      if (!tasks && large && !confirmed_size) {
        const orders = (await db.read((q) => q.query<{ orders: number }>(REPORT_SQL.COUNT_ORDERS_SQL, [ctx.orgId, start, end]))).rows[0]!.orders;
        return {
          content: [
            {
              type: "text",
              text: `This report covers ${start} to ${end}, more than a year: about ${orders} orders. Ask the user to confirm, then call generate_sales_report again with confirmed_size: true.`,
            },
          ],
        };
      }
      let runId: string;
      try {
        runId = await startRun(ctx, db, workflow, { from: start, to: end, confirmed: !tasks && large ? true : undefined });
      } catch (error) {
        return failure("generate_sales_report", error, ctx.requestId, "The report could not be started just now. Try again in a moment.");
      }
      if (tasks) {
        const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
        // A CreateTaskResult: the client follows it with tasks/get. The row exists already, so tasks/get resolves at once.
        return {
          resultType: "task",
          taskId: runId,
          status: "working",
          statusMessage: `Started the sales report for ${start} to ${end}.`,
          createdAt: now,
          lastUpdatedAt: now,
          ttlMs: TASK_TTL_MS,
          pollIntervalMs: POLL_INTERVAL_MS,
        } as unknown as CallToolResult; // the SDK's types predate the Tasks extension
      }
      return {
        content: [{ type: "text", text: `Started the sales report for ${start} to ${end}, run ${runId}. Check it with get_report_status.` }],
        structuredContent: { run_id: runId, from: start, to: end },
      };
    },
  );

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Starts building the company's sales report for one calendar year in the background (the fallback for clients without MCP Tasks; generate_sales_report is the task version). " +
        "It returns a run ID at once; call get_report_status with it to follow the run. When the report is ready it waits for an admin to approve it with approve_report before it is published.",
      inputSchema: z.object({ year: z.number().int().min(2000).max(2100).optional().describe("The calendar year. Leave out for the current year.") }),
      outputSchema: z.object({ run_id: z.string(), year: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: widgetMeta("taskStatus"),
    },
    async ({ year }) => {
      const reportYear = year ?? currentYear();
      try {
        const runId = await startRun(ctx, db, workflow, { from: `${reportYear}-01-01`, to: `${reportYear}-12-31` });
        return {
          content: [{ type: "text", text: `Started the ${reportYear} sales report, run ${runId}. Check it with get_report_status; it usually takes a few seconds.` }],
          structuredContent: { run_id: runId, year: reportYear },
        };
      } catch (error) {
        return failure("start_sales_report", error, ctx.requestId, "The report could not be started just now. Try again in a moment.");
      }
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
        const run = id ? await findRun(ctx, db, id) : undefined;
        if (!run) return fail(run_id ? "No sales report run with that ID in this company." : "This company has no sales report runs yet. Start one with generate_sales_report.");
        const { status, error } = await liveStatus(run, workflow);
        const result = {
          run_id: run.run_id,
          from: run.period_from,
          to: run.period_to,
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
            : status === "awaiting_confirmation"
              ? ` Waiting for the user to confirm the size: ${run.pending_input?.message ?? ""}`
              : status === "awaiting_approval"
                ? " Built and waiting for an admin to approve it with approve_report."
                : status === "published"
                  ? " Published."
                  : ` ${error ?? ""}`;
        return {
          content: [{ type: "text", text: `Report ${run.run_id} for ${run.period_from} to ${run.period_to}: ${status} (${run.stage}).${headline}${next}` }],
          structuredContent: result,
        };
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
        const run = await findRun(ctx, db, run_id);
        if (!run) return fail("No sales report run with that ID in this company.");
        if (run.status !== "awaiting_approval") {
          return fail(
            run.status === "running" || run.status === "awaiting_confirmation"
              ? "The report is still being built. Check get_report_status and approve it once it is awaiting approval."
              : `This report is ${run.status}; there is nothing to approve.`,
          );
        }
        const payload: Approval = { approver_id: ctx.userId, request_id: ctx.requestId };
        await span("workflow.send_event", { "stockroom.event": APPROVAL_EVENT, "stockroom.org_id": ctx.orgId }, async () => (await workflow.get(run.run_id)).sendEvent({ type: APPROVAL_EVENT, payload }));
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
