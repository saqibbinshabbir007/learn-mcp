// OAuth scopes (step 16). Every token must carry stockroom:read to reach /mcp
// at all; a tool or method that changes data also needs stockroom:write.
//
// Scopes say what the *client* was allowed to do. They never replace the role
// check: an admin-only tool still checks the caller's current role in D1 on
// every call, because a member's token can carry stockroom:write too.
import { requireScopes, type AuthInfo, type JSONRPCRequest } from "@modelcontextprotocol/server";

export const READ_SCOPE = "stockroom:read";
export const WRITE_SCOPE = "stockroom:write";
export const SUPPORTED_SCOPES = ["openid", "profile", "email", "offline_access", READ_SCOPE, WRITE_SCOPE] as const;

/**
 * Every tool that changes something. A test compares this list with the tools
 * whose annotations do not say readOnlyHint, so a new write tool cannot be
 * added without deciding its scope here.
 */
export const WRITE_TOOLS = new Set([
  "add_product",
  "add_supplier",
  "add_to_po_draft",
  "approve_purchase_order",
  "cancel_purchase_order",
  "clear_po_draft",
  "create_purchase_order",
  "invite_member",
  "receive_purchase_order",
  "record_stock_movement",
  "remove_member",
  "set_reorder_rule",
  "set_supplier_price",
  "submit_po_draft",
  "update_company_settings",
  // Starts a paid checkout for the company.
  "upgrade_plan",
]);

/** No extension method changes anything in this product (Tasks and Events were not chosen). */
export const WRITE_METHODS = new Set<string>([]);

const needsWrite = requireScopes(WRITE_SCOPE);

/**
 * The scope challenge for one JSON-RPC request, using the SDK's requireScopes.
 * requireScopes only compares the token's scopes with the ones named; which
 * requests need which scope, and the role check, stay ours.
 */
export async function scopeChallenge(request: JSONRPCRequest, authInfo: AuthInfo) {
  const params = (request.params ?? {}) as { name?: unknown };
  const writes = request.method === "tools/call" ? typeof params.name === "string" && WRITE_TOOLS.has(params.name) : WRITE_METHODS.has(request.method);
  return writes ? needsWrite({ request, authInfo }) : undefined;
}
