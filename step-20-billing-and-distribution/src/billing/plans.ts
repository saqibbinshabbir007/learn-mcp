// Plans and what each tool call costs (step 20).
//
// The three plans themselves (name, monthly units, price) live in Neon, in the
// plans table. This file holds what the code needs to reason about them: the
// codes, what a call costs, and which calls are free.
import { z } from "zod";

export const PLAN_CODES = ["free", "team", "business"] as const;
export const PlanCode = z.enum(PLAN_CODES);
export type PlanCode = z.infer<typeof PlanCode>;

/** A company's plan, as get_my_plan and the meter see it. */
export type CompanyPlan = {
  code: PlanCode;
  name: string;
  monthly_units: number;
  price_usd_cents: number;
  rank: number;
  /** "default" when the company has never bought a plan. */
  status: "active" | "canceled" | "default";
};

/** Units a report costs per calendar month it covers: a one-year report is 240 units. */
export const REPORT_UNITS_PER_MONTH = 20;
/** Units an import costs per started block of this many rows. */
export const IMPORT_ROWS_PER_UNIT = 10;
/** An action that would use at least this share of the monthly units asks the user first. */
export const CONFIRM_SHARE = 0.2;

/**
 * Tools that never count against the plan: they show the plan, change it, or
 * say who the user is. A company at its limit can always see why and upgrade.
 */
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan", "who_am_i", "list_my_companies"]);

/** The usage month, in UTC, as YYYY-MM. Usage resets on the first of each month. */
export function usageMonth(now: Date = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/** The first day of the next usage month, YYYY-MM-DD: when the count resets. */
export function resetsOn(now: Date = new Date()): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return next.toISOString().slice(0, 10);
}

/** Calendar months touched by a date range, inclusive: 2026-01-15 to 2026-03-01 is 3. */
export function monthsCovered(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number) as [number, number];
  const [ty, tm] = to.split("-").map(Number) as [number, number];
  return Math.max(1, (ty - fy) * 12 + (tm - fm) + 1);
}

const thisYear = () => new Date().getUTCFullYear();

/**
 * What one call costs, in units. Most calls cost 1. Reports cost by the months
 * they cover and imports by their rows, because those are the calls that make
 * the Workflow, the queue and Neon do real work.
 */
export function callCost(tool: string, args: Record<string, unknown>): number {
  if (tool === "generate_sales_report") {
    const from = typeof args.from === "string" ? args.from : `${thisYear()}-01-01`;
    const to = typeof args.to === "string" ? args.to : `${from.slice(0, 4)}-12-31`;
    return to < from ? 1 : monthsCovered(from, to) * REPORT_UNITS_PER_MONTH;
  }
  if (tool === "start_sales_report") return 12 * REPORT_UNITS_PER_MONTH;
  if (tool === "bulk_import_orders" && typeof args.csv === "string") {
    const rows = args.csv.split(/\r?\n/).filter((line) => line.trim() !== "").length - 1;
    return Math.max(1, Math.ceil(rows / IMPORT_ROWS_PER_UNIT));
  }
  return 1;
}

/** True when an action is large enough, for this plan, that the user should confirm it first. */
export function needsCostConfirmation(cost: number, plan: Pick<CompanyPlan, "monthly_units">): boolean {
  return cost > 1 && cost >= plan.monthly_units * CONFIRM_SHARE;
}

export function formatUsd(cents: number): string {
  return cents === 0 ? "free" : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)} a month`;
}
