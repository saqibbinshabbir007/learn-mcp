// Plans and what each tool call costs (step 20).
//
// The three plans themselves (name, monthly units, price) live in Neon, in the
// plans table. This file holds what the code needs to reason about them: the
// codes and which calls are free. Every other call costs one unit.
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

export function formatUsd(cents: number): string {
  return cents === 0 ? "free" : `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)} a month`;
}
