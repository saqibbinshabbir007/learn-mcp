/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import { changePct, periodRanges, trendMonths } from "../src/dashboard/periods";
import { call } from "./mcp-client";
import { CANARY, seedDemoData, seedOtherCompany, withAdmin } from "./sales-db";
import { newPerson, type Person } from "./tenancy/people";

// Step 19: the dashboard's KPI cards. Period arithmetic is unit tested; the
// tool is tested over MCP as real users, against an independent SQL answer,
// and for tenant isolation.

describe("periods", () => {
  it("compares this month to date with the same days last month", () => {
    expect(periodRanges("this_month", "2026-12-09")).toMatchObject({ current: { from: "2026-12-01", to: "2026-12-09" }, previous: { from: "2026-11-01", to: "2026-11-09" }, months: 1 });
  });
  it("caps the previous period at the end of a shorter month, and crosses the year", () => {
    expect(periodRanges("this_month", "2026-03-31").previous).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodRanges("this_month", "2026-01-15").previous).toEqual({ from: "2025-12-01", to: "2025-12-15" });
  });
  it("uses whole months for last_month, and the same offset for quarters and years", () => {
    expect(periodRanges("last_month", "2026-12-09")).toMatchObject({ current: { from: "2026-11-01", to: "2026-11-30" }, previous: { from: "2026-10-01", to: "2026-10-31" } });
    expect(periodRanges("this_quarter", "2026-12-09")).toMatchObject({ current: { from: "2026-10-01", to: "2026-12-09" }, previous: { from: "2026-07-01", to: "2026-09-09" }, months: 3 });
    expect(periodRanges("this_year", "2026-12-09")).toMatchObject({ current: { from: "2026-01-01", to: "2026-12-09" }, previous: { from: "2025-01-01", to: "2025-12-09" }, months: 12 });
  });
  it("lists six months oldest first, and has no change without a previous value", () => {
    expect(trendMonths("2026-02-10")).toEqual(["2025-09", "2025-10", "2025-11", "2025-12", "2026-01", "2026-02"]);
    expect(changePct(150, 100)).toBe(50);
    expect(changePct(5, 0)).toBeNull();
  });
});

let amna: Person; // company with the demo data
let bilal: Person; // company with renamed demo data
let chand: Person; // company with no sales at all
let asOf: string;

beforeAll(async () => {
  [amna, bilal, chand] = await Promise.all([newPerson("Amna Aziz"), newPerson("Bilal Bashir"), newPerson("Chand Bibi")]);
  await seedDemoData(amna.orgId);
  await seedOtherCompany(bilal.orgId);
  asOf = await withAdmin(async (c) => (await c.query("SELECT to_char(max(order_date), 'YYYY-MM-DD') AS d FROM orders WHERE org_id = $1", [amna.orgId])).rows[0].d);
});

async function sqlRevenue(orgId: string, from: string, to: string): Promise<number> {
  return withAdmin(async (c) =>
    Number((await c.query(
      `SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS r FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3`, [orgId, from, to])).rows[0].r),
  );
}

describe("get_sales_kpis", () => {
  it("returns the four KPIs with changes that match the database, a six-month trend and the widget", async () => {
    const reply = await call(amna.token, "get_sales_kpis", { period: "this_year", as_of: asOf });
    const kpis = reply.result?.structuredContent as Record<string, any>; // any: checked field by field
    expect(kpis.kpis.map((k: { key: string }) => k.key)).toEqual(["revenue", "orders", "average_order_value", "new_customers"]);
    const revenue = kpis.kpis[0];
    expect(revenue.value).toBeCloseTo(await sqlRevenue(amna.orgId, kpis.from, kpis.to), 2);
    expect(revenue.previous).toBeCloseTo(await sqlRevenue(amna.orgId, kpis.previous_from, kpis.previous_to), 2);
    expect(revenue.value).toBeGreaterThan(0);
    expect(kpis.trend).toHaveLength(6);
    expect(kpis.trend.at(-1).month).toBe(asOf.slice(0, 7));
    expect(kpis.currency).toBe("PKR");
    expect(reply.result?.content?.[0]?.text).toMatch(/This year to date .* revenue/);
  });

  it("shows progress toward the playbook target only once the company has one", async () => {
    expect((await call(amna.token, "get_sales_kpis", { as_of: asOf })).result?.structuredContent?.target).toBeNull();
    await call(amna.token, "update_company_playbook", { monthly_revenue_target: 500000 });
    const withTarget = (await call(amna.token, "get_sales_kpis", { period: "this_quarter", as_of: asOf })).result?.structuredContent;
    expect(withTarget?.target?.amount).toBe(1500000);
    expect(withTarget?.target?.achieved_pct).toBeCloseTo((withTarget!.kpis[0].value / 1500000) * 100, 0);
  });

  it("counts only the caller's company: an empty company sees zeros and no target, and nothing from others", async () => {
    const empty = await call(chand.token, "get_sales_kpis", { period: "this_year", as_of: asOf });
    const view = empty.result?.structuredContent as Record<string, any>; // any: checked below
    expect(view.kpis.every((k: { value: number }) => k.value === 0)).toBe(true);
    expect(view.trend.every((t: { revenue: number }) => t.revenue === 0)).toBe(true);
    expect(view.target).toBeNull();
    const other = await call(bilal.token, "get_sales_kpis", { period: "this_year", as_of: asOf });
    expect(JSON.stringify(other.result)).not.toContain(CANARY);
    // Bilal's company has the same orders under other names: the same revenue, computed from his own rows.
    expect(other.result?.structuredContent?.kpis[0].value).toBeCloseTo(await sqlRevenue(bilal.orgId, view.from, view.to), 2);
    expect(other.result?.structuredContent?.target).toBeNull();
  });

  it("takes no company or user ID, and refuses an unknown period", async () => {
    const reply = await call(amna.token, "get_sales_kpis", { period: "this_decade" });
    expect(reply.error?.code ?? (reply.result?.isError ? "tool-error" : "accepted")).not.toBe("accepted");
  });
});

describe("the monthly-sales-review skill", () => {
  it("names only tools that exist, and leads with the KPI cards", async () => {
    const skill = Object.values(import.meta.glob("../src/skills/monthly-sales-review/SKILL.md", { query: "?raw", import: "default", eager: true }))[0] as string;
    const named = new Set([...skill.matchAll(/`((?:get|list|generate|open|start|search|answer)_[a-z_]+)`/g)].map((m) => m[1]!));
    const tools = new Set((((await (await import("./mcp-client")).mcp(amna.token, "tools/list")).result?.tools ?? []) as { name: string }[]).map((t) => t.name));
    expect(named.size).toBeGreaterThanOrEqual(4);
    for (const name of named) expect(tools.has(name), name).toBe(true);
    expect(skill.indexOf("get_sales_kpis")).toBeLessThan(skill.indexOf("get_sales_summary"));
  });
});
