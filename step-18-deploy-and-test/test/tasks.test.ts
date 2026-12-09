import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRMATION_EVENT } from "../src/reports/reports";
import { mcp, mcpRaw } from "./mcp-client";
import { seedDemoData, withAdmin } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// Step 14: sales report runs as MCP tasks (io.modelcontextprotocol/tasks).
// A client that declares the extension gets a task back from
// generate_sales_report, and follows it with tasks/get, tasks/update and
// tasks/cancel. Every task method is bound to the company and user who
// started the run.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
const workflow = () => (env as unknown as Env).SALES_REPORT;

type Member = Person & { userId: string };
async function seeded(name: string): Promise<Member> {
  const person = await newPerson(name);
  await seedDemoData(person.orgId);
  const user = await env.DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?1`).bind(person.email).first<{ id: string }>();
  return { ...person, userId: user!.id };
}

// any: task results are a shape the shared test client does not model.
type Task = Record<string, any>;
const startTask = async (p: Member, args: Record<string, unknown>) => (await mcp(p.token, "tools/call", { name: "generate_sales_report", arguments: args }, TASKS)).result as unknown as Task;
const getTask = async (p: Member, taskId: string) => mcp(p.token, "tasks/get", { taskId }, TASKS) as unknown as Promise<{ result?: Task; error?: { code: number; message: string } }>;

async function waitForTask(p: Member, taskId: string, want: string): Promise<Task> {
  for (let i = 0; i < 80; i++) {
    const reply = await getTask(p, taskId);
    if (reply.result?.status === want) return reply.result;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`task ${taskId} never reached ${want}`);
}

const runRow = (orgId: string, runId: string) =>
  withAdmin(async (c) => (await c.query("SELECT status, refused_reason FROM sales_reports WHERE org_id = $1 AND run_id = $2::uuid", [orgId, runId])).rows[0] as { status: string; refused_reason: string | null });

let hamza: Member; // admin of company A
let bushra: Member; // admin of company B
beforeAll(async () => {
  hamza = await seeded("Hamza Hashmi");
  bushra = await seeded("Bushra Baig");
});

describe("the Tasks extension", () => {
  it("is declared by the server", async () => {
    const body = await (await mcpRaw(hamza.token, "server/discover")).text();
    expect(body).toContain("io.modelcontextprotocol/tasks");
  });

  it("turns generate_sales_report into a task, followed to the finished report with tasks/get", { timeout: 60_000 }, async () => {
    const created = await startTask(hamza, { from: "2026-01-01", to: "2026-12-31" });
    expect(created).toMatchObject({ resultType: "task", status: "working", ttlMs: expect.any(Number), pollIntervalMs: 2000 });
    expect(created.taskId).toMatch(/^[0-9a-f-]{36}$/);

    const done = await waitForTask(hamza, created.taskId, "completed");
    expect(done.resultType).toBe("complete");
    expect(done.result.structuredContent.summary.orders).toBe(139);
    expect(done.result.content[0].text).toContain("139 orders");
    expect(done.result.isError).toBeUndefined();
  });

  it("asks to confirm a range longer than a year (input_required), and goes on after tasks/update", { timeout: 60_000 }, async () => {
    const created = await startTask(hamza, { from: "2025-01-01", to: "2026-12-31" });
    const asking = await waitForTask(hamza, created.taskId, "input_required");
    const [key, request] = Object.entries(asking.inputRequests as Record<string, Task>)[0]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params).toMatchObject({ mode: "form", requestedSchema: { required: ["confirm"] } });
    expect(request.params.message).toContain("151 orders");

    const ack = await mcp(hamza.token, "tasks/update", { taskId: created.taskId, inputResponses: { [key]: { action: "accept", content: { confirm: true } } } }, TASKS);
    expect(ack.error).toBeUndefined();
    const done = await waitForTask(hamza, created.taskId, "completed");
    expect(done.result.structuredContent.summary.orders).toBe(151);
    expect(done.result.structuredContent.summary.months).toHaveLength(24);
  });

  it("cancels the task when the user declines the size", { timeout: 60_000 }, async () => {
    const created = await startTask(hamza, { from: "2025-01-01", to: "2026-12-31" });
    const asking = await waitForTask(hamza, created.taskId, "input_required");
    const key = Object.keys(asking.inputRequests)[0]!;
    await mcp(hamza.token, "tasks/update", { taskId: created.taskId, inputResponses: { [key]: { action: "decline" } } }, TASKS);
    const cancelled = await waitForTask(hamza, created.taskId, "cancelled");
    expect(cancelled.statusMessage).toContain("chose not to build");
  });

  it("cancelling a task terminates its Workflow run", { timeout: 60_000 }, async () => {
    const created = await startTask(hamza, { from: "2025-01-01", to: "2026-12-31" });
    await waitForTask(hamza, created.taskId, "input_required");
    const ack = await mcp(hamza.token, "tasks/cancel", { taskId: created.taskId }, TASKS);
    expect(ack.error).toBeUndefined();
    expect((await (await workflow().get(created.taskId)).status()).status).toBe("terminated");
    expect((await getTask(hamza, created.taskId)).result?.status).toBe("cancelled");
    expect((await runRow(hamza.orgId, created.taskId)).status).toBe("cancelled");
  });

  it("refuses task methods from a client that did not declare the extension", async () => {
    const created = await startTask(hamza, { from: "2026-01-01", to: "2026-01-31" });
    const response = await mcpRaw(hamza.token, "tasks/get", { taskId: created.taskId });
    const reply = JSON.parse((await response.text()).replace(/^[\s\S]*?data: /, "")) as { error?: { code: number } };
    expect(reply.error?.code).toBe(-32021);
  });
});

describe("tenant isolation", () => {
  it("refuses another company's task ID in tasks/get, tasks/update and tasks/cancel, and leaves the run alone", { timeout: 60_000 }, async () => {
    const created = await startTask(hamza, { from: "2025-01-01", to: "2026-12-31" });
    const asking = await waitForTask(hamza, created.taskId, "input_required");
    const key = Object.keys(asking.inputRequests)[0]!;

    const get = await getTask(bushra, created.taskId);
    expect(get.error).toMatchObject({ code: -32602, message: expect.stringContaining("Task not found") });
    const update = await mcp(bushra.token, "tasks/update", { taskId: created.taskId, inputResponses: { [key]: { action: "accept", content: { confirm: true } } } }, TASKS);
    expect(update.error?.code).toBe(-32602);
    const cancel = await mcp(bushra.token, "tasks/cancel", { taskId: created.taskId }, TASKS);
    expect(cancel.error?.code).toBe(-32602);

    // Still waiting for Hamza's answer, untouched.
    expect((await getTask(hamza, created.taskId)).result?.status).toBe("input_required");
    expect((await (await workflow().get(created.taskId)).status()).status).not.toBe("terminated");
    await mcp(hamza.token, "tasks/cancel", { taskId: created.taskId }, TASKS);
  });
});

describe("authority at run time", () => {
  it("cancels a task whose user was removed while it waited in input_required", { timeout: 60_000 }, async () => {
    const kiran = await seeded("Kiran Kazmi");
    const created = await startTask(kiran, { from: "2025-01-01", to: "2026-12-31" });
    const asking = await waitForTask(kiran, created.taskId, "input_required");
    const key = Object.keys(asking.inputRequests)[0]!;

    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`).bind(kiran.userId, kiran.orgId).run();
    // The removed user can no longer reach the server at all.
    const refused = await mcpRaw(kiran.token, "tasks/update", { taskId: created.taskId, inputResponses: { [key]: { action: "accept", content: { confirm: true } } } }, TASKS);
    expect(refused.status).toBe(403);
    // Even if an answer from them arrives (sent before the removal, say), the Workflow re-checks and cancels.
    await (await workflow().get(created.taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload: { key, user_id: kiran.userId, confirmed: true } });
    for (let i = 0; i < 80 && (await runRow(kiran.orgId, created.taskId)).status !== "cancelled"; i++) await new Promise((r) => setTimeout(r, 250));
    const row = await runRow(kiran.orgId, created.taskId);
    expect(row).toEqual({ status: "cancelled", refused_reason: expect.stringContaining("no longer a member") });
  });
});

describe("the fallback for clients without Tasks", () => {
  it("returns a run ID to follow with get_report_status", async () => {
    const reply = await mcp(bushra.token, "tools/call", { name: "generate_sales_report", arguments: { from: "2026-01-01", to: "2026-06-30" } });
    expect(reply.result?.structuredContent?.run_id).toMatch(/^[0-9a-f-]{36}$/);
    expect((reply.result as Task).resultType).not.toBe("task");
  });

  it("asks for the size confirmation with a plain second call instead of input_required", { timeout: 60_000 }, async () => {
    const first = await mcp(bushra.token, "tools/call", { name: "generate_sales_report", arguments: { from: "2025-01-01", to: "2026-12-31" } });
    expect(first.result?.content?.[0]?.text).toContain("call generate_sales_report again with confirmed_size: true");
    expect(first.result?.structuredContent).toBeUndefined();
    const second = await mcp(bushra.token, "tools/call", { name: "generate_sales_report", arguments: { from: "2025-01-01", to: "2026-12-31", confirmed_size: true } });
    const runId = second.result?.structuredContent?.run_id as string;
    for (let i = 0; i < 80; i++) {
      const s = await mcp(bushra.token, "tools/call", { name: "get_report_status", arguments: { run_id: runId } });
      if (s.result?.structuredContent?.status === "awaiting_approval") return expect(s.result.structuredContent.summary.orders).toBe(151);
      expect(s.result?.structuredContent?.status).not.toBe("awaiting_confirmation");
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("the confirmed run never finished");
  });
});
