import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { RateVerdict } from "./user-state";
import { READ_LIMIT, WRITE_LIMIT } from "./user-state";

/** The text the model sees when the limit is reached: what happened, when to try again, and not to retry sooner. */
export function rateLimited(retryAfterSeconds: number, kind: "write" | "read" = "write"): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text:
          (kind === "write"
            ? `Rate limit reached: at most ${WRITE_LIMIT} changes per user per minute. Nothing was changed by this call. `
            : `Rate limit reached: at most ${READ_LIMIT} reads per user per minute. `) +
          `Try again in ${retryAfterSeconds} second(s); retrying sooner will be refused the same way. Tell the user if they are waiting.`,
      },
    ],
  };
}

/**
 * Wraps every write tool registered on this server after the call, so it
 * checks the caller's rate limit before it runs. A tool counts as a write
 * unless it says readOnlyHint: true, so a new write tool is limited by
 * default and cannot be forgotten.
 */
export function limitWriteTools(server: McpServer, check: () => Promise<RateVerdict>, checkRead?: () => Promise<RateVerdict>): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is generic over each tool's schemas; the wrapper only
  // passes the arguments through unchanged, so their types do not matter here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, handler: (...args: any[]) => any) => {
    if (config?.annotations?.readOnlyHint === true) {
      if (!checkRead) return register(name, config, handler);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return register(name, config, async (...args: any[]) => {
        const verdict = await checkRead();
        if (!verdict.ok) return rateLimited(verdict.retryAfterSeconds, "read");
        return handler(...args);
      });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return register(name, config, async (...args: any[]) => {
      const verdict = await check();
      if (!verdict.ok) return rateLimited(verdict.retryAfterSeconds);
      return handler(...args);
    });
  };
}
