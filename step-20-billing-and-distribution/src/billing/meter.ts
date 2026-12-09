// The plan check on every tool call (step 20).
//
// Wraps every tool registered after it, the same way the rate limit does, so
// a new tool is metered by default and cannot be forgotten. For each call:
//
// 1. Tools in FREE_TOOLS (get_my_plan, upgrade_plan, who_am_i,
//    list_my_companies) pass straight through.
// 2. The call's cost is worked out from its arguments (most cost 1).
// 3. A call that would use a large share of the plan (a year-long report on
//    the free plan) asks the user first, with the step 16 confirmation: a
//    form-mode elicitation with a sealed requestState, or the two-call
//    fallback. It says how much of the monthly limit the call will use.
// 4. The company's CompanyUsage object spends the units, or refuses. Refused
//    calls do nothing and return a clear message with the upgrade link.
import type { CallToolResult, McpServer, RequestStateCodec } from "@modelcontextprotocol/server";
import { z, type ZodObject, type ZodRawShape } from "zod";
import { ConfirmFields, confirmDestructive, type ConfirmState } from "../security/confirm";
import type { UsageVerdict } from "../state/company-usage";
import { callCost, FREE_TOOLS, needsCostConfirmation, resetsOn, type CompanyPlan } from "./plans";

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

const ConfirmationOutput = { confirmation_required: z.boolean().optional(), confirmation_token: z.string().optional() };

/** Tools whose cost depends on their size. They get the confirmation fields for clients without forms. */
const SIZED_TOOLS = new Set(["generate_sales_report", "start_sales_report", "bulk_import_orders"]);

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

export function meterTools(server: McpServer, billing: Billing, confirm: RequestStateCodec<ConfirmState>): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is generic over each tool's schemas; the wrapper only
  // reads the arguments and passes them through unchanged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, handler: (...args: any[]) => any) => {
    if (FREE_TOOLS.has(name)) return register(name, config, handler);
    const sized = SIZED_TOOLS.has(name);
    // Clients without forms confirm a large call by sending these back (step 16's fallback).
    // The result may then be a confirmation request instead of the tool's own output, so a sized
    // tool's output schema also allows that shape (its own fields become optional).
    const metered = !sized
      ? config
      : {
          ...config,
          ...(config?.inputSchema ? { inputSchema: (config.inputSchema as ZodObject<ZodRawShape>).extend(ConfirmFields) } : {}),
          ...(config?.outputSchema ? { outputSchema: (config.outputSchema as ZodObject<ZodRawShape>).partial().extend(ConfirmationOutput) } : {}),
        };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return register(name, metered, async (...args: any[]) => {
      const input = (args.length > 1 ? args[0] : {}) as Record<string, unknown>;
      const serverCtx = args[args.length - 1];
      const plan = await billing.plan();
      const cost = callCost(name, input);
      if (sized && needsCostConfirmation(cost, plan)) {
        const share = Math.round((cost / plan.monthly_units) * 100);
        const confirmation = await confirmDestructive(confirm, serverCtx, {
          tool: name,
          args: input,
          expect: "USE",
          field: "USE",
          irreversible: false,
          what: `This uses ${cost} of the ${plan.monthly_units} monthly units in the company's ${plan.name} plan (${share} percent).`,
        });
        if (!confirmation.confirmed) return confirmation.result;
      }
      const verdict = await billing.consume(cost, plan.monthly_units);
      if (!verdict.ok) return limitReached(billing, plan, verdict, cost);
      return handler(...args);
    });
  };
}
