// One sales report run: a row in sales_reports (so every later call can check
// the company under row-level security) plus its Workflow instance. Shared by
// the task tool (generate_sales_report), the step 13 tools and tasks/*.
import { span } from "../observability/trace";
import { tenantEnvelope, type TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { REPORT_SQL, type PendingInput, type ReportParams, type ReportSummary } from "./reports";

export type RunStatus = "running" | "awaiting_confirmation" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";

export type RunRow = {
  run_id: string;
  requested_by: string;
  year: number;
  period_from: string;
  period_to: string;
  status: RunStatus;
  stage: string;
  summary: ReportSummary | null;
  pending_input: PendingInput | null;
  approved_by: string | null;
  refused_reason: string | null;
  created_at: string;
  published_at: string | null;
  updated_at: string;
};

export async function startRun(
  ctx: TenantContext,
  db: TenantDb,
  workflow: Workflow<ReportParams>,
  range: { from: string; to: string; confirmed?: boolean },
): Promise<string> {
  const runId = crypto.randomUUID();
  // Recorded first, under the company, so status, approval and tasks/* can check ownership before touching the instance.
  await db.write((q) => q.query(REPORT_SQL.INSERT_RUN_SQL, [ctx.orgId, runId, ctx.userId, range.from, range.to]));
  try {
    await span("workflow.create", { "stockroom.workflow": "sales-report", "stockroom.org_id": ctx.orgId }, () =>
      workflow.create({ id: runId, params: { envelope: tenantEnvelope(ctx), from: range.from, to: range.to, ...(range.confirmed ? { confirmed: true } : {}), ...(ctx.plan ? { plan: ctx.plan.code } : {}) } }),
    );
  } catch (error) {
    await db.write((q) => q.query(REPORT_SQL.END_RUN_SQL, [ctx.orgId, runId, "failed", "The run could not be started."])).catch(() => undefined);
    throw error;
  }
  return runId;
}

export function findRun(ctx: TenantContext, db: TenantDb, runId: string): Promise<RunRow | undefined> {
  return db.read(async (q) => (await q.query<RunRow>(REPORT_SQL.GET_RUN_SQL, [ctx.orgId, runId])).rows[0]);
}

/**
 * The run's status, with the Workflow's own word on failure: our table says
 * where the run got to; the instance says whether a step failed for good.
 */
export async function liveStatus(run: RunRow, workflow: Workflow<ReportParams>): Promise<{ status: RunStatus; error: string | null }> {
  let status = run.status;
  let error = run.refused_reason;
  if (status === "running" || status === "awaiting_confirmation" || status === "awaiting_approval") {
    const instance = await (await workflow.get(run.run_id)).status().catch(() => null);
    if (instance && (instance.status === "errored" || instance.status === "terminated")) {
      status = instance.status === "terminated" ? "cancelled" : "failed";
      error = instance.status === "terminated" ? "The run was cancelled." : `A step failed after its retries: ${instance.error?.message ?? "unknown error"}`.slice(0, 300);
    }
  }
  return { status, error };
}
