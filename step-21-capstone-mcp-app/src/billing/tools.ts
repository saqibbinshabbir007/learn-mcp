// get_my_plan and upgrade_plan (step 20).
//
// get_my_plan shows the company's plan and this month's usage, in text and in
// a small widget, with an upgrade link for admins. There is no checkout inside
// the widget or the chat: payment happens only on Stripe's own page.
//
// upgrade_plan (admins) starts a Stripe Checkout for a bigger plan. Where the
// client supports elicitation it answers input_required with a URL-mode
// elicitation that opens Checkout; elsewhere it returns the link. Either way
// the plan changes only when Stripe's webhook confirms the payment.
import { inputRequired, type CallToolResult, type McpServer, type RequestStateCodec } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ConfirmState } from "../security/confirm";
import type { TenantContext } from "../tenant/context";
import { widgetMeta } from "../ui/widgets";
import { startCheckout, upgradeProblem, type CheckoutDeps } from "./checkout";
import type { Billing } from "./meter";
import { formatUsd, PlanCode, resetsOn, usageMonth, type CompanyPlan } from "./plans";
import { listPlans } from "./store";

const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

export type BillingToolDeps = CheckoutDeps & {
  billing: Billing;
  /** Units used this month, without spending any. */
  usedThisMonth: () => Promise<number>;
  confirm: RequestStateCodec<ConfirmState>;
};

const PlanSummary = z.object({ code: PlanCode, name: z.string(), monthly_units: z.number(), price: z.string() });

const MyPlanOutput = z.object({
  plan: PlanSummary.extend({ status: z.enum(["active", "canceled", "default"]) }),
  month: z.string(),
  used: z.number(),
  limit: z.number(),
  remaining: z.number(),
  used_pct: z.number(),
  resets_on: z.string(),
  can_upgrade: z.boolean(),
  upgrade_url: z.string().nullable(),
  plans: z.array(PlanSummary),
});

type ServerCtx = { mcpReq: { requestState?: <T>() => T | undefined; envelope?: Record<string, unknown> } };

function clientElicitsUrls(serverCtx: unknown): boolean {
  const caps = (serverCtx as ServerCtx).mcpReq.envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return Boolean(caps?.elicitation?.url);
}

export function registerBillingTools(server: McpServer, ctx: TenantContext, deps: BillingToolDeps): void {
  const summary = (p: { code: PlanCode; name: string; monthly_units: number; price_usd_cents: number }) => ({
    code: p.code,
    name: p.name,
    monthly_units: p.monthly_units,
    price: formatUsd(p.price_usd_cents),
  });

  server.registerTool(
    "get_my_plan",
    {
      title: "Show the company's plan and usage",
      description:
        "Shows the company's Stockroom plan, how many of this month's usage units it has used and when they reset, and the other plans. " +
        "Use it when the user asks about their plan, usage or limits, or after a tool says the monthly limit is reached. " +
        "Each tool call costs 1 unit, except who_am_i, list_my_companies, get_my_plan and upgrade_plan, which are free. It does not use any units.",
      inputSchema: z.object({}),
      outputSchema: MyPlanOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: widgetMeta("myPlan"),
    },
    async () => {
      const [plan, used, plans] = await Promise.all([deps.billing.plan(), deps.usedThisMonth(), listPlans(deps.billingDb(ctx.orgId))]);
      const remaining = Math.max(0, plan.monthly_units - used);
      const url = deps.billing.showUpgrades ? await deps.billing.upgradeUrl() : null;
      const status = plan.status === "canceled" ? " (the paid plan was cancelled)" : "";
      const next =
        !deps.billing.showUpgrades || plan.code === "business"
          ? ""
          : url
            ? ` An admin can upgrade outside the chat at ${url}, or ask to upgrade here.`
            : " An owner or admin can upgrade the plan.";
      return {
        content: [
          {
            type: "text",
            // The plan list goes in the text too: some clients show the model only the text, not structuredContent.
            text:
              `The company is on the ${plan.name} plan${status}: ${used} of ${plan.monthly_units} units used this month, ${remaining} left, resetting on ${resetsOn()}. ` +
              `Plans: ${plans.map((p) => `${p.name}, ${p.monthly_units} units a month, ${p.price_usd_cents === 0 ? "free" : `$${p.price_usd_cents / 100} a month`}`).join("; ")}.${next}`,
          },
        ],
        structuredContent: {
          plan: { ...summary(plan), status: plan.status },
          month: usageMonth(),
          used,
          limit: plan.monthly_units,
          remaining,
          used_pct: Math.min(100, Math.round((used / plan.monthly_units) * 1000) / 10),
          resets_on: resetsOn(),
          can_upgrade: deps.billing.showUpgrades && ctx.role === "admin" && plan.code !== "business",
          upgrade_url: url,
          // A listing that may not show plans gets only the company's own plan.
          plans: deps.billing.showUpgrades ? plans.map(summary) : [],
        },
      };
    },
  );

  // A listing that may not promote upgrades (OpenAI's guidelines) has no upgrade tool at all.
  if (!deps.billing.showUpgrades) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade the company's plan (admins only)",
      description:
        "Starts a Stripe Checkout, in test mode, to move the company to a bigger plan (team or business). Only owners and admins can use it; for members it returns a permission error, so do not retry. " +
        "Call it only when the user asks to upgrade. It opens Stripe's own checkout page outside the chat; never ask the user for card details. " +
        "The plan changes only when Stripe confirms the payment, usually within a minute; check with get_my_plan.",
      inputSchema: z.object({ plan: z.enum(["team", "business"]).describe("The plan to move to.") }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, serverCtx) => {
      if (ctx.role !== "admin") return fail("Only an owner or admin of the company can change its plan. Ask one of them to upgrade.");

      // The retry after the user finished (or closed) the checkout page: the SDK has already checked the sealed state.
      const state = (serverCtx as unknown as ServerCtx).mcpReq.requestState?.<ConfirmState>();
      if (state !== undefined) {
        if (state.tool !== "upgrade_plan" || state.args !== plan) return fail("This answer was for a different request. Nothing was changed.");
        const now: CompanyPlan = await deps.billing.plan();
        const done = now.code === plan;
        return {
          content: [
            {
              type: "text",
              text: done
                ? `Stripe has confirmed the payment: the company is now on the ${now.name} plan.`
                : `The checkout page was opened. The company is still on the ${now.name} plan until Stripe confirms the payment, usually within a minute. Check with get_my_plan.`,
            },
          ],
          structuredContent: { plan: now.code, changed: done },
        };
      }

      const current = await deps.billing.plan();
      const plans = await listPlans(deps.billingDb(ctx.orgId));
      const target = plans.find((p) => p.code === plan)!;
      const problem = upgradeProblem(current, target);
      if (problem) return fail(problem);

      let session;
      try {
        session = await startCheckout(deps, ctx.orgId, ctx.userId, plan);
      } catch (error) {
        console.error(JSON.stringify({ event: "checkout_error", orgId: ctx.orgId, requestId: ctx.requestId, kind: (error as Error).name }));
        return fail("Checkout is not available just now. Nothing was charged. Try again in a few minutes.");
      }
      const what = `Upgrade to the ${target.name} plan: ${target.monthly_units} units a month, ${formatUsd(target.price_usd_cents)} (Stripe test mode).`;

      if (clientElicitsUrls(serverCtx)) {
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({ message: `${what} Stripe's checkout page opens in your browser; card details are entered only there.`, url: session.url }),
          },
          requestState: await deps.confirm.mint({ tool: "upgrade_plan", args: plan }, serverCtx as never),
        }) as unknown as CallToolResult;
      }
      return {
        content: [
          {
            type: "text",
            text: `${what} Give the user this link to pay on Stripe's own page, outside the chat: ${session.url} . Never ask for card details in the chat. The plan changes once Stripe confirms the payment; check with get_my_plan.`,
          },
        ],
        structuredContent: { checkout_url: session.url, plan },
      };
    },
  );
}
