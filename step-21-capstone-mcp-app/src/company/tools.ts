import { z } from "zod";
import type { RequestStateCodec } from "@modelcontextprotocol/server";
import { ConfirmFields, confirmDestructive, type ConfirmState } from "../security/confirm";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { Auth } from "../auth/auth";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import { Settings, getSettings, updateSettings } from "./settings";

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/** A 403-style answer. The model is told not to retry, because the role, not the input, is the problem. */
function adminsOnly(action: string): CallToolResult {
  return fail(`Only company admins can ${action}. You are a member of this company, not an admin, so do not retry; ask one of your company's admins.`);
}

const INVITATION_DAYS = 7;

export interface CompanyToolDeps {
  ctx: TenantContext;
  db: TenantDb;
  d1: D1Database;
  cache: KVNamespace;
  auth: () => Auth;
  /** The server's public origin, for invitation links. */
  baseUrl: string;
  /** Seals destructive-tool confirmations (step 16). */
  confirm: RequestStateCodec<ConfirmState>;
}

const Company = z.object({ name: z.string(), role: z.string(), current: z.boolean() });
const ListCompaniesOutput = z.object({ companies: z.array(Company), howToSwitch: z.string() });

const SettingsOutput = z.object({ settings: Settings });

const UpdateSettingsInput = z
  .object({
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, "Use a three-letter ISO currency code such as PKR, USD or AED")
      .transform((value) => value.toUpperCase())
      .optional()
      .describe("Three-letter ISO currency code, for example PKR, USD or AED."),
    fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("Month the fiscal year starts, 1 (January) to 12. Pakistan uses 7 (July)."),
    sales_threshold: z.number().min(0).max(1_000_000_000).optional().describe("Order value above which a sale counts as large, in the company's currency."),
    monthly_sales_threshold: z
      .number()
      .positive()
      .max(100_000_000_000)
      .optional()
      .describe("A month's total sales that raises the sales.threshold_reached event, in the company's currency."),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), "Give at least one setting to change.");

const InviteInput = z.object({
  email: z.email().max(254).describe("The email address of the person to invite. They must sign in with this same address to accept."),
  role: z.enum(["member", "admin"]).default("member").describe("member (default) or admin."),
});

const InviteOutput = z.object({ email: z.string(), role: z.string(), link: z.string(), expiresAt: z.string() });

const RemoveInput = z.object({
  email: z.email().max(254).describe("The email address of the member to remove from this company."),
  ...ConfirmFields,
});

const RemoveOutput = z.object({
  removed: z.string().optional(),
  confirmation_required: z.boolean().optional(),
  confirmation_token: z.string().optional(),
});

/**
 * Company tools: which companies you belong to, the company's settings, and
 * its members. None takes a company or user ID: the company is the one this
 * connection was made for, and admin rights are read from the membership
 * table on every request.
 */
export function registerCompanyTools(server: McpServer, deps: CompanyToolDeps): void {
  const { ctx, db, d1, cache } = deps;

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the signed-in user belongs to, with their role in each, and marks the one this connection is for. " +
        "A connection always works in one company. To work in another, the user disconnects and connects again, choosing that company; no tool can switch it.",
      inputSchema: z.object({}),
      outputSchema: ListCompaniesOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const { results } = await d1
        .prepare(
          `SELECT o."id" AS id, o."name" AS name, m."role" AS role
             FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
            WHERE m."userId" = ?1 ORDER BY o."name"`,
        )
        .bind(ctx.userId)
        .all<{ id: string; name: string; role: string }>();
      const companies = results.map((row) => ({ name: row.name, role: row.role, current: row.id === ctx.orgId }));
      const howToSwitch =
        companies.length > 1
          ? "To work in another company, disconnect this connector and connect again; you will be asked which company to use."
          : "You belong to one company.";
      const current = companies.find((company) => company.current)?.name ?? "";
      return ok(`You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}; this connection is for ${current}. ${howToSwitch}`, {
        companies,
        howToSwitch,
      });
    },
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Show company settings",
      description: "Shows the company's settings: currency, the month its fiscal year starts, and the order value that counts as a large sale.",
      inputSchema: z.object({}),
      outputSchema: SettingsOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await getSettings(cache, ctx, db);
        return ok(
          `Currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, large sale above ${settings.sales_threshold}, monthly sales threshold ${settings.monthly_sales_threshold}.`,
          { settings },
        );
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_error", tool: "get_company_settings", requestId: ctx.requestId, kind: (error as Error).name }));
        return fail("The settings could not be read just now. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Change company settings (admins only)",
      description:
        "Changes one or more of the company's settings: currency, fiscal year start month, large-sale threshold, monthly sales threshold (for the sales.threshold_reached event). Only admins may use it; " +
        "for members it returns a permission error, so do not retry. Fields left out keep their current value.",
      inputSchema: UpdateSettingsInput,
      outputSchema: SettingsOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      if (ctx.role !== "admin") return adminsOnly("change company settings");
      try {
        const settings = await updateSettings(cache, ctx, db, change);
        return ok(
          `Saved. Currency ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, large sale above ${settings.sales_threshold}, monthly sales threshold ${settings.monthly_sales_threshold}.`,
          { settings },
        );
      } catch (error) {
        console.error(JSON.stringify({ event: "tool_error", tool: "update_company_settings", requestId: ctx.requestId, kind: (error as Error).name }));
        return fail("The settings could not be saved just now. Nothing was changed. Try again in a moment.");
      }
    },
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to the company (admins only)",
      description:
        "Creates an invitation for an email address to join the company as a member or admin, and returns a link to send them. " +
        "The server sends no email: give the link to the admin to pass on. The invitee opens it, signs in with that same email address, and accepts. " +
        "Inviting the same address again returns the same link while it is valid. Only admins may use it.",
      inputSchema: InviteInput,
      outputSchema: InviteOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      if (ctx.role !== "admin") return adminsOnly("invite people");
      const address = email.toLowerCase();
      const already = await d1
        .prepare(
          `SELECT 1 FROM "member" m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?1 AND lower(u."email") = ?2`,
        )
        .bind(ctx.orgId, address)
        .first();
      if (already) return fail(`${address} is already a member of this company.`);

      // Writes go through Better Auth's own database adapter, so the row matches what its organization plugin expects.
      const { adapter } = await deps.auth().$context;
      const pending = await adapter.findMany<{ id: string; role: string; expiresAt: Date }>({
        model: "invitation",
        where: [
          { field: "organizationId", value: ctx.orgId },
          { field: "email", value: address },
          { field: "status", value: "pending" },
        ],
      });
      let invitation = pending.find((row) => new Date(row.expiresAt).getTime() > Date.now() && row.role === role);
      invitation ??= await adapter.create<{ organizationId: string; email: string; role: string; status: string; expiresAt: Date; createdAt: Date; inviterId: string }, { id: string; role: string; expiresAt: Date }>({
        model: "invitation",
        data: {
          organizationId: ctx.orgId,
          email: address,
          role,
          status: "pending",
          expiresAt: new Date(Date.now() + INVITATION_DAYS * 24 * 3600 * 1000),
          createdAt: new Date(),
          inviterId: ctx.userId,
        },
      });
      const link = `${deps.baseUrl}/invite?id=${encodeURIComponent(invitation.id)}`;
      const expiresAt = new Date(invitation.expiresAt).toISOString();
      return ok(
        `Invitation for ${address} as ${role}. Send them this link: ${link} . They must sign in or create an account with ${address} to accept. It expires on ${expiresAt.slice(0, 10)}.`,
        { email: address, role, link, expiresAt },
      );
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from the company (admins only)",
      description:
        "Removes a member from the company by email address. They lose access to the company's data on their very next request, even from a connection they already have. " +
        "It asks the user to confirm by typing the member's email (a form where the client supports one, otherwise a confirmation_token to send back with confirm_text). " +
        "Admins cannot remove themselves. Only admins may use it.",
      inputSchema: RemoveInput,
      outputSchema: RemoveOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, serverCtx) => {
      const { email } = args;
      if (ctx.role !== "admin") return adminsOnly("remove people");
      const address = email.toLowerCase();
      const target = await d1
        .prepare(
          `SELECT m."id" AS id, m."userId" AS userId FROM "member" m JOIN "user" u ON u."id" = m."userId"
            WHERE m."organizationId" = ?1 AND lower(u."email") = ?2`,
        )
        .bind(ctx.orgId, address)
        .first<{ id: string; userId: string }>();
      // The same answer for an address that exists elsewhere and one that exists nowhere.
      if (!target) return fail(`${address} is not a member of this company.`);
      if (target.userId === ctx.userId) return fail("You cannot remove yourself. Ask another admin of this company to do it.");

      // Irreversible: confirmed by the user typing the email, sealed to this user, tool and arguments.
      const confirmation = await confirmDestructive(deps.confirm, serverCtx, {
        tool: "remove_member",
        args: { ...args, email: address },
        expect: address,
        what: `This removes ${address} from the company: they lose access to its data on their next request.`,
        field: `the member's email (${address})`,
      });
      if (!confirmation.confirmed) return confirmation.result;

      const { adapter } = await deps.auth().$context;
      await adapter.delete({ model: "member", where: [{ field: "id", value: target.id }] });
      console.log(JSON.stringify({ event: "member_removed", orgId: ctx.orgId, by: ctx.userId, requestId: ctx.requestId }));
      return ok(`Removed ${address} from the company. Their next request is refused.`, { removed: address });
    },
  );
}
