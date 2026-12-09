// Confirmations for destructive tools (step 16).
//
// A destructive tool first answers input_required: a form-mode elicitation
// that says exactly what will happen and asks the user to type a word the
// tool names (the member's email, or CLEAR). The client shows the form, then
// calls the same tool again with the answer and the requestState we sent.
//
// requestState round-trips through the client, so it is attacker-controlled.
// It is sealed with the SDK's createRequestStateCodec (HMAC-SHA256, an expiry,
// a constant-time check), keyed by the CONFIRMATION_SECRET Wrangler secret.
// The codec binds only what we give it:
//
// - bind():   `${orgId}\0${userId}` from the verified tenant context, so a
//             state minted for one user in one company fails for anyone else;
// - payload:  { tool, args }, the tool name and a SHA-256 of the arguments,
//             so a state for one tool or one set of arguments cannot approve
//             another;
// - ttl:      five minutes.
//
// The SDK refuses a state that is changed, expired or bound to someone else
// before the handler runs (-32602). The handler then checks tool and
// arguments, and what the user typed.
//
// Clients without elicitation get the plain two-call fallback: the first call
// returns a summary and a sealed confirmation_token, and the second call must
// send it back with confirm_text, the word the user typed.
import { acceptedContent, createRequestStateCodec, inputRequired, type CallToolResult, type RequestStateCodec } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context";

export const CONFIRM_TTL_SECONDS = 300;

export type ConfirmState = { tool: string; args: string };

/** Fields a destructive tool adds to its input for the two-call fallback. */
export const ConfirmFields = {
  confirmation_token: z
    .string()
    .max(2000)
    .optional()
    .describe("Only for clients without forms: the confirmation_token the first call returned. Leave out on the first call."),
  confirm_text: z.string().max(254).optional().describe("Only with confirmation_token: exactly what the user typed to confirm."),
};

const Answer = z.object({ typed: z.string().max(254) });

/** One codec per request, bound to the verified company and user. */
export function confirmationCodec(secret: string, ctx: Pick<TenantContext, "orgId" | "userId">): RequestStateCodec<ConfirmState> {
  return createRequestStateCodec<ConfirmState>({ key: secret, ttlSeconds: CONFIRM_TTL_SECONDS, bind: () => `${ctx.orgId}\0${ctx.userId}` });
}

async function hashArgs(args: Record<string, unknown>): Promise<string> {
  const { confirmation_token: _t, confirm_text: _c, ...rest } = args;
  const canonical = JSON.stringify(Object.keys(rest).sort().map((k) => [k, rest[k]]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return btoa(String.fromCharCode(...digest));
}

type ServerCtx = {
  mcpReq: {
    requestState?: <T>() => T | undefined;
    inputResponses?: Record<string, unknown>;
    envelope?: Record<string, unknown>;
  };
};

function supportsElicitation(serverCtx: ServerCtx): boolean {
  const caps = serverCtx.mcpReq.envelope?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: unknown } | undefined;
  return Boolean(caps?.elicitation);
}

const refuse = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

export type Confirmation = { confirmed: true } | { confirmed: false; result: CallToolResult };

/**
 * Asks for, or checks, the user's confirmation of one destructive call.
 * Returns confirmed: true only when the user typed `expect` for this exact
 * tool and these exact arguments, as this user, in this company, in time.
 */
export async function confirmDestructive(
  codec: RequestStateCodec<ConfirmState>,
  serverCtx: unknown,
  spec: { tool: string; args: Record<string, unknown>; expect: string; what: string; field: string; irreversible?: boolean },
): Promise<Confirmation> {
  const sctx = serverCtx as ServerCtx;
  const argsHash = await hashArgs(spec.args);
  const matches = (state: ConfirmState | undefined) => state?.tool === spec.tool && state.args === argsHash;
  const typedOk = (typed: unknown) => typeof typed === "string" && typed.trim().toLowerCase() === spec.expect.toLowerCase();
  const nothing = " Nothing was changed.";
  // Step 20 reuses this for costly actions, which use part of the plan but can be undone.
  const undoNote = spec.irreversible === false ? "" : " This cannot be undone.";

  // A retry carrying requestState: the SDK has already verified its seal, expiry and binding.
  const state = sctx.mcpReq.requestState?.<ConfirmState>();
  if (state !== undefined) {
    if (typeof state !== "object" || !matches(state)) return { confirmed: false, result: refuse(`This confirmation was for a different request.${nothing} Start again.`) };
    const answer = acceptedContent(sctx.mcpReq.inputResponses, "confirm", Answer);
    if (!answer) return { confirmed: false, result: refuse(`The user did not confirm.${nothing}`) };
    if (!typedOk(answer.typed)) return { confirmed: false, result: refuse(`What the user typed did not match ${spec.field}.${nothing}`) };
    return { confirmed: true };
  }

  // The two-call fallback.
  const token = spec.args.confirmation_token;
  if (typeof token === "string") {
    let sealed: ConfirmState;
    try {
      sealed = await codec.verify(token, serverCtx as never);
    } catch {
      return { confirmed: false, result: refuse(`The confirmation token is missing, changed, expired or not yours.${nothing} Call ${spec.tool} again without it to get a new one.`) };
    }
    if (!matches(sealed)) return { confirmed: false, result: refuse(`This confirmation token was for a different request.${nothing}`) };
    if (!typedOk(spec.args.confirm_text)) return { confirmed: false, result: refuse(`confirm_text must be exactly what the user typed: ${spec.field}.${nothing}`) };
    return { confirmed: true };
  }

  const sealed = await codec.mint({ tool: spec.tool, args: argsHash }, serverCtx as never);
  if (supportsElicitation(sctx)) {
    return {
      confirmed: false,
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `${spec.what}${undoNote} Type ${spec.field} to confirm.`,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type ${spec.field}`, maxLength: 254 } },
              required: ["typed"],
            },
          }),
        },
        requestState: sealed,
      }) as unknown as CallToolResult,
    };
  }
  return {
    confirmed: false,
    result: {
      content: [
        {
          type: "text",
          text:
            `${spec.what}${undoNote} It needs the user's confirmation. Ask the user to type ${spec.field}, ` +
            `then call ${spec.tool} again with the same arguments plus confirmation_token and confirm_text (what they typed). The token expires in five minutes.`,
        },
      ],
      structuredContent: { confirmation_required: true, confirmation_token: sealed },
    },
  };
}
