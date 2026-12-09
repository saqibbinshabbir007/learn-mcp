// Custom spans for Workers traces (step 17). With "traces" on in
// wrangler.jsonc, Cloudflare traces every request, fetch and binding call on
// its own; these spans add the steps that matter to us, with our names and
// attributes: each tool call, each tenant transaction, and each queue send and
// Workflow call. Where the runtime has no tracing API (an older local
// runtime), the work runs exactly the same without a span.
//
// Attributes hold IDs and names only: never arguments, record text, tokens or
// personal data.
import * as workers from "cloudflare:workers";

type Attributes = Record<string, string | number | boolean | undefined>;
type SpanLike = { setAttribute(k: string, v: string | number | boolean): unknown; setStatus(s: { code: "ok" | "error"; message?: string }): unknown; recordException(e: { name: string; message?: string }): void };

const tracing = (workers as unknown as { tracing?: { enterSpan<T>(name: string, fn: (span: SpanLike) => T): T } }).tracing;

/** Runs work inside a named span. Errors are recorded on the span and rethrown unchanged. */
export function span<T>(name: string, attributes: Attributes, work: () => Promise<T>): Promise<T> {
  if (!tracing?.enterSpan) return work();
  return tracing.enterSpan(name, async (s) => {
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined) s.setAttribute(key, value);
    try {
      const result = await work();
      s.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      const e = error as Error;
      // The error's class only: messages can carry record text.
      s.recordException({ name: e?.name ?? "Error" });
      s.setStatus({ code: "error", message: e?.name ?? "Error" });
      throw error;
    }
  });
}
