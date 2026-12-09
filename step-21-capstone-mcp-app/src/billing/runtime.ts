// The plan check for background work (step 20). A report or import can run
// long after the call that started it. If the company's subscription ended in
// the meantime, the work stops at its next check instead of finishing on a
// plan the company no longer has. The plan is read from Neon each time, never
// from the cache.
import { billingDb } from "../tenant/router";
import { PLAN_CODES, PlanCode } from "./plans";
import { currentPlan } from "./store";

type BillingEnv = Parameters<typeof billingDb>[0];

/** The plan a company without a row is on: DEFAULT_PLAN from the Worker's vars, else free. */
export function defaultPlanOf(env: Record<string, unknown>): PlanCode {
  const parsed = PlanCode.safeParse(env.DEFAULT_PLAN);
  return parsed.success ? parsed.data : "free";
}

const rank = (plan: PlanCode) => PLAN_CODES.indexOf(plan);

/**
 * Why the work must stop, or null when the company still has the plan it was
 * started on (or a bigger one). Work started before step 20 has no plan and
 * is not checked.
 */
export async function planEnded(env: BillingEnv, orgId: string, startedOn: PlanCode | undefined): Promise<string | null> {
  if (!startedOn) return null;
  const now = await currentPlan(billingDb(env, orgId), orgId, defaultPlanOf(env));
  if (rank(now.code) >= rank(startedOn)) return null;
  return `Stopped: this was started on the ${startedOn} plan, and the company is now on the ${now.name} plan, so the work was not finished.`;
}
