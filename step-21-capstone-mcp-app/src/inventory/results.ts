// Small helpers every inventory and purchasing tool uses to answer: a short
// text for the model, the same data as structured content, and errors that say
// what to do next instead of a stack trace.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { InputProblem } from "./inventory";

export function ok(text: string, structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

export function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * Says what a write changed, so the model does not guess the old value from
 * the user's wording: " (was 10)" or " (unchanged)".
 */
export function was(now: string | number, old: string | number): string {
  return now === old ? " (unchanged)" : ` (was ${old})`;
}

/** A 403-style answer. The model is told not to retry, because the role, not the input, is the problem. */
export function managersOnly(action: string): CallToolResult {
  return fail(`Only managers can ${action}. You are staff in this company, so do not retry; ask a manager to do it.`);
}

/**
 * Turns an error into a result. An InputProblem's message is written for the
 * user and goes back as is. Anything else is logged by kind only (its text can
 * quote row values) and answered with a retry hint.
 */
export function failure(tool: string, requestId: string, error: unknown, nothingChanged = true): CallToolResult {
  if (error instanceof InputProblem) return fail(error.message);
  console.error(JSON.stringify({ event: "tool_error", tool, requestId, kind: (error as Error)?.name ?? "unknown", code: (error as { code?: unknown })?.code ?? null }));
  return fail(`The stockroom data could not be reached just now.${nothingChanged ? " Nothing was changed." : ""} Try again in a moment.`);
}
