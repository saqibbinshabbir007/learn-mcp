import { env } from "cloudflare:workers";
import { introspectWorkflow } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/sales/db";
import { APPROVAL_EVENT, mergePages, readOrdersPage, type Partial, type ReportSummary } from "../src/reports/reports";
import { call } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";
import { newPerson, setRole, type Person } from "./tenancy/people";

// Step 13: the generate_sales_report Workflow, driven by start_sales_report,
// get_report_status and approve_report. The Workflow runs for real in the
// local runtime; the introspector lets a test wait for it, fail a step on
// purpose, deliver the approval event or force its timeout.

const YEAR = 2026;
const RANGE = { from: "2026-01-01", to: "2026-12-31" };
const workflow = () => (env as unknown as Env).SALES_REPORT;

type Member = Person & { userId: string };
async function seeded(name: string): Promise<Member> {
  const person = await newPerson(name);
  await seedDemoData(person.orgId);
  const user = await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(person.email).first<{ id: string }>();
  return { ...person, userId: user!.id };
}

const runOf = (orgId: string, runId: string) =>
  withAdmin(async (c) => (await c.query("SELECT status, stage, approved_by, refused_reason, summary FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid", [orgId, runId])).rows[0]);

/** Waits until get_report_status reports the given status. */
async function waitForStatus(token: string, runId: string, want: string) {
  for (let i = 0; i < 80; i++) {
    const s = (await call(token, "get_report_status", { run_id: runId })).result?.structuredContent;
    if (s?.status === want) return s;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`run ${runId} never reached ${want}`);
}

let introspector: Awaited<ReturnType<typeof introspectWorkflow>> | undefined;
afterEach(async () => {
  await introspector?.dispose();
  introspector = undefined;
});

let admin: Member; // Maryam: admin of company A
let other: Member; // Tariq: admin of company B
beforeAll(async () => {
  admin = await seeded("Maryam Malik");
  other = await seeded("Tariq Toor");
});

describe("the report totals", () => {
  it("add up the same whether the year is read in one page or in many", async () => {
    const connection = { connectionString: (env as unknown as Env).HYPERDRIVE.connectionString, orgId: admin.orgId };
    const read = (pageSize: number) =>
      forTenant(connection, async (db) => {
        const pages: Partial[] = [];
        let cursor = "0";
        for (;;) {
          const page = await readOrdersPage(db, admin.orgId, RANGE, cursor, pageSize);
          pages.push(page.partial);
          if (!page.next) return { summary: mergePages(RANGE, pages, false), pages: pages.length };
          cursor = page.next;
        }
      }, { readOnly: true });
    const whole = await read(1000);
    const paged = await read(25);
    expect(paged.pages).toBeGreaterThan(5);
    expect(paged.summary).toEqual(whole.summary);
    expect(whole.summary.orders).toBe(139);
    expect(whole.summary.months).toHaveLength(12);
    expect(whole.summary.top_products.length).toBeGreaterThan(0);
  });
});

describe("migration 0014", () => {
  it("still accepts a step 13 style insert with only a year, so earlier steps on the same branch keep working", async () => {
    const period = await withAdmin(async (c) => {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [admin.orgId]);
      const row = (
        await c.query(
          "INSERT INTO sales_reports (org_id, run_id, requested_by, year) VALUES ($1, gen_random_uuid(), 'step-13', 2025) RETURNING to_char(period_from, 'YYYY-MM-DD') AS f, to_char(period_to, 'YYYY-MM-DD') AS t",
          [admin.orgId],
        )
      ).rows[0];
      await c.query("ROLLBACK");
      return row;
    });
    expect(period).toEqual({ f: "2025-01-01", t: "2025-12-31" });
  });
});

describe("the generate_sales_report Workflow", () => {
  it("builds the report, waits for an admin's approval, then publishes it", { timeout: 60_000 }, async () => {
    const started = await call(admin.token, "start_sales_report", { year: YEAR });
    const runId = started.result?.structuredContent?.run_id as string;
    expect(runId).toMatch(/^[0-9a-f-]{36}$/);

    const waiting = await waitForStatus(admin.token, runId, "awaiting_approval");
    expect(waiting.stage).toBe("waiting for approval");
    expect((waiting.summary as ReportSummary).orders).toBe(139);
    expect(waiting.started_by_you).toBe(true);

    const approved = await call(admin.token, "approve_report", { run_id: runId });
    expect(approved.result?.isError).toBeFalsy();
    const published = await waitForStatus(admin.token, runId, "published");
    expect(published.published_at).toBeTruthy();
    expect((await runOf(admin.orgId, runId)).approved_by).toBe(admin.userId);

    // Approving again has nothing to approve.
    const again = await call(admin.token, "approve_report", { run_id: runId });
    expect(again.result?.content?.[0]?.text).toContain("published; there is nothing to approve");
  });

  it("retries a failed step on its own and still saves exactly one report", { timeout: 60_000 }, async () => {
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "save report" }, new Error("Neon is briefly unreachable"), 2);
    });
    const runId = (await call(admin.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    const [instance] = await introspector.get();
    expect(await instance!.waitForStepResult({ name: "save report" })).toBe(true);
    await waitForStatus(admin.token, runId, "awaiting_approval");
    const rows = await withAdmin(async (c) => (await c.query("SELECT count(*)::int AS n FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid", [admin.orgId, runId])).rows[0].n);
    expect(rows).toBe(1);
  });

  it("reports a step that keeps failing as failed, with the error", { timeout: 60_000 }, async () => {
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "compute totals" }, new Error("totals broke"));
    });
    const runId = (await call(admin.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    const [instance] = await introspector.get();
    await instance!.waitForStatus("errored");
    const status = (await call(admin.token, "get_report_status", { run_id: runId })).result?.structuredContent;
    expect(status).toMatchObject({ status: "failed", error: expect.stringContaining("totals broke") });
  });

  it("does not publish when the approver was demoted between approval and publish", { timeout: 60_000 }, async () => {
    const approver = await seeded("Sadia Sheikh");
    introspector = await introspectWorkflow(workflow());
    // The approval event as approve_report sends it, from an admin at the time; then the approver is demoted before publish runs.
    await introspector.modifyAll(async (m) => {
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approver_id: approver.userId, request_id: "test-approval" } });
    });
    await setRole(approver.email, approver.orgId, "member");
    const runId = (await call(approver.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    const [instance] = await introspector.get();
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toMatchObject({ status: "refused" });
    const run = await runOf(approver.orgId, runId);
    expect(run).toMatchObject({ status: "refused", approved_by: null, refused_reason: expect.stringContaining("no longer an admin") });
  });

  it("does not publish when the person who started it was removed mid-run", { timeout: 60_000 }, async () => {
    const starter = await seeded("Asma Aslam");
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approver_id: starter.userId, request_id: "test-approval" } });
    });
    const runId = (await call(starter.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    const [instance] = await introspector.get();
    // Removed while the run is under way: whichever step comes next re-checks membership in the database.
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(starter.userId, starter.orgId).run();
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toMatchObject({ status: "refused" });
    const run = await runOf(starter.orgId, runId);
    expect(run).toMatchObject({ status: "refused", approved_by: null, refused_reason: expect.stringContaining("no longer") });
  });

  it("marks the report expired when nobody approves it in time", { timeout: 60_000 }, async () => {
    introspector = await introspectWorkflow(workflow());
    await introspector.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    const runId = (await call(admin.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    const [instance] = await introspector.get();
    await instance!.waitForStatus("complete");
    expect(await instance!.getOutput()).toMatchObject({ status: "expired" });
    expect((await call(admin.token, "get_report_status", { run_id: runId })).result?.structuredContent?.status).toBe("expired");
  });
});

describe("tenant isolation and roles", () => {
  it("never shows or approves another company's run", { timeout: 60_000 }, async () => {
    const runId = (await call(admin.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    await waitForStatus(admin.token, runId, "awaiting_approval");
    const status = await call(other.token, "get_report_status", { run_id: runId });
    expect(status.result?.content?.[0]?.text).toContain("No sales report run with that ID in this company");
    const approve = await call(other.token, "approve_report", { run_id: runId });
    expect(approve.result?.content?.[0]?.text).toContain("No sales report run with that ID in this company");
    expect((await runOf(admin.orgId, runId)).status).toBe("awaiting_approval");
    // Without an ID, the other company sees only its own latest run, or none.
    const latest = await call(other.token, "get_report_status");
    expect(latest.result?.structuredContent?.run_id ?? null).not.toBe(runId);
  });

  it("lets a member start and follow a report, but not approve it", { timeout: 60_000 }, async () => {
    // Tariq is demoted to member of their own company; this is the last test that uses Tariq.
    const member = other;
    await setRole(member.email, member.orgId, "member");
    const runId = (await call(member.token, "start_sales_report", { year: YEAR })).result?.structuredContent?.run_id as string;
    await waitForStatus(member.token, runId, "awaiting_approval");
    const approve = await call(member.token, "approve_report", { run_id: runId });
    expect(approve.result?.content?.[0]?.text).toContain("Only company admins");
  });
});
