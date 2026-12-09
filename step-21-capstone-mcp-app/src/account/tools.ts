import { z } from "zod";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { companyName, listCompanyMembers, userName, type Identity } from "../auth/identity";

const WhoAmIOutput = z.object({
  name: z.string(),
  email: z.string(),
  company: z.string(),
  role: z.enum(["admin", "member"]),
});

const Member = z.object({
  name: z.string(),
  email: z.string(),
  role: z.string(),
  joinedAt: z.string(),
});

const ListMembersOutput = z.object({ company: z.string(), members: z.array(Member) });

function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

/**
 * Account tools. Neither takes a user or company as input: both read the
 * caller's identity, which the server built from the verified token.
 */
export function registerAccountTools(server: McpServer, db: D1Database, identity: Identity): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Show my account",
      description:
        "Shows who is signed in to this connection: name, email, the company the connection is for, and the role in that company (admin, a manager, or member, staff). " +
        "Use it when the user asks which account or company they are using.",
      inputSchema: z.object({}),
      outputSchema: WhoAmIOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      const [user, company] = await Promise.all([
        userName(db, identity.userId),
        companyName(db, identity.orgId),
      ]);
      const result = {
        name: user?.name ?? "",
        email: user?.email ?? "",
        company: company ?? "",
        role: identity.role,
      };
      return ok(`Signed in as ${result.name} (${result.email}), ${identity.role} of ${result.company}.`, result);
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (managers)",
      description:
        "Lists the people in the signed-in user's company with their role. Only managers (company admins) may use it; " +
        "for members it returns a permission error, so do not retry it for them.",
      inputSchema: z.object({}),
      outputSchema: ListMembersOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // The role check runs on every call. Hiding the tool would not stop a direct call.
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Forbidden (403): only managers (company admins) can list members. Ask a manager of your company if you need this list.",
            },
          ],
        };
      }
      const [company, members] = await Promise.all([
        companyName(db, identity.orgId),
        listCompanyMembers(db, identity.orgId),
      ]);
      return ok(`${company ?? "Your company"} has ${members.length} member(s).`, {
        company: company ?? "",
        members,
      });
    },
  );
}
