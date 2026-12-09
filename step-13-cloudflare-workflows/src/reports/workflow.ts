// The generate_sales_report Workflow (step 13). Durable execution: each
// step.do() result is saved when the step finishes, so if the run is
// interrupted (a deploy, a crash, a retry) it resumes after the last finished
// step instead of starting again. A failing step is retried on its own.
//
// Every step is safe to run more than once:
// - "check the requester" and the page reads only read (plus a stage label);
// - "compute totals" is pure arithmetic on saved page results;
// - "save report", "publish" and the end steps are UPDATEs guarded by the
//   status they move from, so a second run of the same step changes nothing.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { currentRole } from "../auth/identity";
import type { TenantContext } from "../tenant/context";
import { resolvePlacement, tenantDb, type TenantDb } from "../tenant/router";
import { Approval, APPROVAL_EVENT, APPROVAL_TIMEOUT, MAX_PAGES, mergePages, ReportParams, readOrdersPage, REPORT_SQL, type Partial } from "./reports";

type WorkflowEnv = { DB: D1Database; HYPERDRIVE: Hyperdrive; CACHE: KVNamespace } & Record<string, unknown>;

/** Database steps: a few quick retries with backoff, then the run fails with the error. */
const DB_STEP: WorkflowStepConfig = { retries: { limit: 4, delay: "2 seconds", backoff: "exponential" }, timeout: "1 minute" };

export type ReportOutcome = { status: "published" | "refused" | "expired"; reason?: string };

export class SalesReportWorkflow extends WorkflowEntrypoint<WorkflowEnv, ReportParams> {
  /** The run's tenant database, rebuilt from the envelope (never from anything a user typed). */
  private async tenant(params: ReportParams): Promise<{ ctx: TenantContext; db: TenantDb }> {
    const { orgId, userId, requestId } = params.envelope;
    const placement = await resolvePlacement(this.env, orgId);
    // The role is re-checked in the database before each consequential step; this only fills the type.
    const ctx: TenantContext = { orgId, userId, requestId, role: "member", clientId: "workflow:sales-report", tier: placement.tier };
    return { ctx, db: tenantDb(this.env, ctx, placement) };
  }

  private async end(db: TenantDb, orgId: string, runId: string, status: "refused" | "expired", reason: string): Promise<ReportOutcome> {
    await db.write((q) => q.query(REPORT_SQL.END_RUN_SQL, [orgId, runId, status, reason]));
    console.log(JSON.stringify({ event: "report_ended", orgId, runId, status }));
    return { status, reason };
  }

  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    const params = ReportParams.parse(event.payload);
    const runId = event.instanceId;
    const { orgId, userId } = params.envelope;

    const allowed = await step.do("check the requester", DB_STEP, async () => {
      const { db } = await this.tenant(params);
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        await this.end(db, orgId, runId, "refused", "The person who started this report is no longer a member of the company.");
        return false;
      }
      await db.write((q) => q.query(REPORT_SQL.SET_STAGE_SQL, [orgId, runId, "reading orders"]));
      return true;
    });
    if (!allowed) return { status: "refused", reason: "requester is no longer a member" };

    // One step per page of orders, so a retry re-reads one page, and each page's totals are saved as it finishes.
    const pages: Partial[] = [];
    let cursor = "0";
    let partial = true;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const result = await step.do(`read orders page ${page}`, DB_STEP, async () => {
        const { db } = await this.tenant(params);
        return db.read((q) => readOrdersPage(q, orgId, params.year, cursor));
      });
      pages.push(result.partial);
      if (!result.next) {
        partial = false;
        break;
      }
      cursor = result.next;
    }

    const summary = await step.do("compute totals", async () => mergePages(params.year, pages, partial));

    const saved = await step.do("save report", DB_STEP, async () => {
      const { db } = await this.tenant(params);
      // Authority at run time: the requester may have been removed while the pages were read.
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        await this.end(db, orgId, runId, "refused", "The person who started this report is no longer a member of the company.");
        return false;
      }
      await db.write((q) => q.query(REPORT_SQL.SAVE_SUMMARY_SQL, [orgId, runId, JSON.stringify(summary)]));
      return true;
    });
    if (!saved) return { status: "refused", reason: "requester is no longer a member" };

    // The instance waits here, using no CPU, until approve_report sends the event or the timeout passes.
    let approval: Approval;
    try {
      const received = await step.waitForEvent<Approval>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = Approval.parse(received.payload);
    } catch {
      return step.do("mark expired", DB_STEP, async () => {
        const { db } = await this.tenant(params);
        return this.end(db, orgId, runId, "expired", `No admin approved the report within ${APPROVAL_TIMEOUT}.`);
      });
    }

    return step.do("publish", DB_STEP, async (): Promise<ReportOutcome> => {
      const { db } = await this.tenant(params);
      // Re-checked right before publishing: the approver must still be an admin, and the requester still a member.
      const approverRole = await currentRole(this.env.DB, approval.approver_id, orgId);
      if (approverRole !== "admin") {
        return this.end(db, orgId, runId, "refused", "The admin who approved this report is no longer an admin of the company, so it was not published.");
      }
      if (!(await currentRole(this.env.DB, userId, orgId))) {
        return this.end(db, orgId, runId, "refused", "The person who started this report is no longer a member of the company, so it was not published.");
      }
      await db.write((q) => q.query(REPORT_SQL.PUBLISH_SQL, [orgId, runId, approval.approver_id]));
      console.log(JSON.stringify({ event: "report_published", orgId, runId, requestId: approval.request_id }));
      return { status: "published" };
    });
  }
}
