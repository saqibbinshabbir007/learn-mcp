import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { span } from "../src/observability/trace";
import { call } from "./mcp-client";
import { seedDemoData } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// Step 17: every tool call writes one structured JSON log line, with IDs,
// outcome and duration, and never the arguments, the result or a token.
let amna: Person;
beforeAll(async () => {
  amna = await newPerson("Amna Aziz");
  await seedDemoData(amna.orgId);
});

const spies: ReturnType<typeof vi.spyOn>[] = [];
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

function captureLogs(): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  spies.push(
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      try {
        lines.push(JSON.parse(String(args[0])));
      } catch {
        // Not a JSON line: not ours.
      }
    }),
  );
  return lines;
}

describe("structured tool-call logs", () => {
  it("logs one line per call with tool, user, outcome and duration, and nothing from the arguments", async () => {
    const lines = captureLogs();
    await call(amna.token, "list_orders", { customer: "Karachi Foods", limit: 2 });
    await call(amna.token, "get_order", { order_no: "SO-999999" });
    const toolLines = lines.filter((l) => l.event === "tool_call");
    expect(toolLines.map((l) => l.tool)).toEqual(["list_orders", "get_order"]);
    for (const line of toolLines) {
      expect(Object.keys(line).sort()).toEqual(["clientId", "durationMs", "event", "orgId", "outcome", "requestId", "tool", "userId"].sort());
      expect(line.orgId).toBe(amna.orgId);
      expect(typeof line.durationMs).toBe("number");
    }
    expect(toolLines[0]!.outcome).toBe("ok");
    expect(toolLines[1]!.outcome).toBe("error");
    const all = JSON.stringify(lines);
    expect(all).not.toContain("Karachi Foods");
    expect(all).not.toContain(amna.token);
    expect(all).not.toContain(amna.email);
  });
});

describe("spans", () => {
  it("returns the work's result and rethrows its error unchanged", async () => {
    await expect(span("test.ok", { "stockroom.org_id": "org_1" }, async () => 42)).resolves.toBe(42);
    const failure = new RangeError("boom");
    await expect(span("test.fail", {}, async () => Promise.reject(failure))).rejects.toBe(failure);
  });
});
