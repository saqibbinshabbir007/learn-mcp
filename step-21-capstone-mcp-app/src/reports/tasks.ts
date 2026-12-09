// The MCP Tasks extension (io.modelcontextprotocol/tasks, beta) for sales
// report runs. The SDK has no Tasks extension yet, so the three methods are
// registered here on the low-level server, the same way the SDK's own skills
// extension registers its methods:
//
// - a tools/call of generate_sales_report from a client that declared Tasks
//   returns a task (resultType "task") whose ID is the Workflow instance ID;
// - tasks/get reads the run: working (with progress), input_required (with an
//   elicitation form), completed (with the report), failed or cancelled;
// - tasks/update carries the answer to the size question to the Workflow;
// - tasks/cancel terminates the Workflow instance.
//
// Every task method finds the run in Neon under row-level security, and only
// for the user who started it. A task ID from another company, or another
// user, is "not found": the Workflow instance behind it is never touched.
import { span } from "../observability/trace";
import { ProtocolError, ProtocolErrorCode, type CallToolResult, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { CONFIRMATION_EVENT, REPORT_SQL, type Confirmation, type ReportParams } from "./reports";
import { findRun, liveStatus, type RunRow } from "./runs";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** How long a task stays readable: the approval wait (7 days) plus margin. */
export const TASK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const POLL_INTERVAL_MS = 2000;
/** The spec's code for a request the client has not declared the extension for. */
const MISSING_CAPABILITY = -32021;

type RequestContext = { mcpReq?: { envelope?: Record<string, unknown>; inputResponses?: unknown } };

/** True when this request's client declared the Tasks extension in its per-request capabilities. */
export function clientSupportsTasks(requestCtx: unknown): boolean {
  const envelope = (requestCtx as RequestContext)?.mcpReq?.envelope;
  const capabilities = envelope?.["io.modelcontextprotocol/clientCapabilities"] as { extensions?: Record<string, unknown> } | undefined;
  return Boolean(capabilities?.extensions && TASKS_EXTENSION in capabilities.extensions);
}

const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");

/** The report as a tool result: what a completed task returns, and what the widget shows. */
export function reportResult(run: RunRow): CallToolResult {
  const s = run.summary;
  const text = s
    ? `Sales report ${s.from} to ${s.to}: ${s.orders} orders, revenue ${s.revenue}. ` +
      `Top product: ${s.top_products[0]?.product ?? "none"}; top customer: ${s.top_customers[0]?.customer ?? "none"}. ` +
      (run.status === "published" ? "Published." : run.status === "awaiting_approval" ? "Waiting for an admin to approve it with approve_report." : `Status: ${run.status}.`)
    : `The report was not built: ${run.refused_reason ?? run.status}.`;
  return {
    content: [{ type: "text", text }],
    structuredContent: { run_id: run.run_id, status: run.status, from: run.period_from, to: run.period_to, summary: run.summary },
    ...(s ? {} : { isError: true }),
  };
}

/** The DetailedTask for one run, in the extension's shape. */
export async function taskView(run: RunRow, workflow: Workflow<ReportParams>): Promise<Record<string, unknown>> {
  const { status, error } = await liveStatus(run, workflow);
  const base = {
    taskId: run.run_id,
    createdAt: run.created_at,
    lastUpdatedAt: run.updated_at,
    ttlMs: TASK_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  switch (status) {
    case "running":
      return { ...base, status: "working", statusMessage: `Building the report: ${run.stage}.` };
    case "awaiting_confirmation": {
      const pending = run.pending_input!;
      return {
        ...base,
        status: "input_required",
        statusMessage: pending.message,
        inputRequests: {
          [pending.key]: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: pending.message,
              requestedSchema: {
                type: "object",
                properties: { confirm: { type: "boolean", title: "Build this report", description: `${pending.orders} orders` } },
                required: ["confirm"],
              },
            },
          },
        },
      };
    }
    // The report is built: the task's job is done. Publishing is a separate admin decision (approve_report).
    case "awaiting_approval":
    case "published":
    case "expired":
      return { ...base, status: "completed", statusMessage: run.stage, result: reportResult(run) };
    // A business refusal is a completed task whose tool result is an error.
    case "refused":
      return { ...base, status: "completed", statusMessage: error ?? "refused", result: reportResult(run) };
    case "cancelled":
      return { ...base, status: "cancelled", statusMessage: error ?? "The report was cancelled." };
    case "failed":
      return { ...base, status: "failed", statusMessage: error ?? "The report failed.", error: { code: -32603, message: error ?? "The report failed." } };
  }
}

const TaskIdParams = z.looseObject({ taskId: z.string().uuid() });
const TaskIdOnly = z.looseObject({ taskId: z.string().uuid() });
// The SDK lifts inputResponses off the request before handlers run (it is
// reserved multi-round-trip material) and hands it over at ctx.mcpReq.
const InputResponses = z.record(
  z.string(),
  z.looseObject({ action: z.enum(["accept", "decline", "cancel"]), content: z.record(z.string(), z.unknown()).optional() }),
);

/**
 * Registers tasks/get, tasks/update and tasks/cancel, and declares the
 * extension. Called per request, with that request's verified tenant context.
 */
export function registerTasks(server: McpServer, ctx: TenantContext, db: TenantDb, workflow: Workflow<ReportParams>): void {
  const low = server.server;

  // The run, only if it belongs to this company (row-level security) and to this user.
  const ownRun = async (taskId: string, requestCtx: unknown): Promise<RunRow> => {
    if (!clientSupportsTasks(requestCtx)) {
      throw new ProtocolError(MISSING_CAPABILITY as ProtocolErrorCode, "Missing required client capability", {
        requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      });
    }
    const run = await findRun(ctx, db, taskId);
    if (!run || run.requested_by !== ctx.userId) throw notFound();
    return run;
  };

  low.setRequestHandler("tasks/get", { params: TaskIdParams }, async (params: z.infer<typeof TaskIdParams>, requestCtx: unknown) => {
    const run = await ownRun(params.taskId, requestCtx);
    return taskView(run, workflow);
  });

  low.setRequestHandler("tasks/update", { params: TaskIdOnly }, async (params: z.infer<typeof TaskIdOnly>, requestCtx: unknown) => {
    const run = await ownRun(params.taskId, requestCtx);
    const parsed = InputResponses.safeParse((requestCtx as RequestContext)?.mcpReq?.inputResponses ?? (params as Record<string, unknown>).inputResponses);
    if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "inputResponses must map each request key to { action, content }.");
    const pending = run.pending_input;
    // Answers to questions that are not outstanding are ignored, as the extension says.
    const response = pending && run.status === "awaiting_confirmation" ? parsed.data[pending.key] : undefined;
    if (pending && response) {
      const confirmed = response.action === "accept" && response.content?.confirm === true;
      // user_id is the verified caller, never input: the Workflow checks it against the run's starter.
      const payload: Confirmation = { key: pending.key, user_id: ctx.userId, confirmed };
      await span("workflow.send_event", { "stockroom.event": CONFIRMATION_EVENT, "stockroom.org_id": ctx.orgId }, async () => (await workflow.get(run.run_id)).sendEvent({ type: CONFIRMATION_EVENT, payload }));
    }
    return {};
  });

  low.setRequestHandler("tasks/cancel", { params: TaskIdParams }, async (params: z.infer<typeof TaskIdParams>, requestCtx: unknown) => {
    const run = await ownRun(params.taskId, requestCtx);
    if (["running", "awaiting_confirmation", "awaiting_approval"].includes(run.status)) {
      // Terminating the instance stops the Workflow for good; the row records why.
      await span("workflow.terminate", { "stockroom.org_id": ctx.orgId }, async () => (await workflow.get(run.run_id)).terminate()).catch(() => undefined);
      await db.write((q) => q.query(REPORT_SQL.CANCEL_SQL, [ctx.orgId, run.run_id, "The user cancelled the report."]));
    }
    return {};
  });

  low.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });
}
