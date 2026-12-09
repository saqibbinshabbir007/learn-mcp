// The plan check on every tool call (step 20).
//
// Wraps every tool registered after it, the same way the rate limit does, so
// a new tool is metered by default and cannot be forgotten. For each call:
//
// 1. Tools in FREE_TOOLS (get_my_plan, upgrade_plan, who_am_i,
//    list_my_companies) pass straight through.
// 2. Every other call costs one unit. Inventory has no call whose work grows
//    with its input the way step 20's reports and imports did, so there is no
//    sized cost and no cost confirmation.
// 3. The company's CompanyUsage object spends the unit, or refuses. Refused
//    calls do nothing and return a clear message with the upgrade link.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { UsageVerdict } from "../state/company-usage";
import { FREE_TOOLS, resetsOn, type CompanyPlan } from "./plans";

/** Units one call costs. */
export const CALL_COST = 1;

/** What the meter needs for one request, built in buildServer. */
export type Billing = {
  /** The company's plan, read once per request (KV for up to a minute, then Neon). */
  plan: () => Promise<CompanyPlan>;
  /** Spends units from this month's count in the company's CompanyUsage object. */
  consume: (cost: number, limit: number) => Promise<UsageVerdict>;
  /** An upgrade link for this caller, or null (not an admin, already on the top plan, or upgrades hidden). */
  upgradeUrl: () => Promise<string | null>;
  /** False for a listing that may not promote upgrades (the ChatGPT directory): limits stay, links go. */
  showUpgrades: boolean;
};

export async function limitReached(billing: Billing, plan: CompanyPlan, verdict: UsageVerdict, cost: number): Promise<CallToolResult> {
  const remaining = Math.max(0, verdict.limit - verdict.used);
  const url = await billing.upgradeUrl();
  const next = !billing.showUpgrades
    ? ""
    : url
      ? ` An admin can upgrade the plan outside the chat, at ${url} (the link works for an hour).`
      : " An owner or admin of the company can upgrade the plan.";
  const need = cost > 1 ? ` This call needs ${cost} units and ${remaining} remain.` : "";
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          `Monthly limit reached: the company has used ${verdict.used} of the ${verdict.limit} units in its ${plan.name} plan this month.${need} ` +
          `Nothing was done by this call. Usage resets on ${resetsOn()}.${next} Tell the user; retrying now will be refused the same way.`,
      },
    ],
    structuredContent: { limit_reached: true, plan: plan.code, used: verdict.used, limit: verdict.limit, cost, resets_on: resetsOn(), upgrade_url: billing.showUpgrades ? url : null },
  };
}

export function meterTools(server: McpServer, billing: Billing): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is generic over each tool's schemas; the wrapper passes the arguments through unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, handler: (...args: any[]) => any) => {
    if (FREE_TOOLS.has(name)) return register(name, config, handler);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return register(name, config, async (...args: any[]) => {
      const plan = await billing.plan();
      const verdict = await billing.consume(CALL_COST, plan.monthly_units);
      if (!verdict.ok) return limitReached(billing, plan, verdict, CALL_COST);
      return handler(...args);
    });
  };
}
