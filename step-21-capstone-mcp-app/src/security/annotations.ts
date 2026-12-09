// Complete tool annotations (step 20, for the directories). Claude's review
// wants a title and the right hints on every tool; OpenAI's wants readOnlyHint,
// destructiveHint and openWorldHint as explicit booleans. Each tool declares
// its own hints; this wrapper only fills in what follows from them, so no tool
// is listed with a hint missing:
// - annotations.title from the tool's title;
// - destructiveHint: false for a read-only tool (it cannot destroy anything);
// - openWorldHint: false where a tool did not say (only upgrade_plan reaches Stripe, and it says so).
import type { McpServer } from "@modelcontextprotocol/server";

export function explicitAnnotations(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // any: registerTool is generic over each tool's schemas; only the annotations are changed.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = (name: string, config: any, handler: any) => {
    const given = config?.annotations ?? {};
    const readOnly = given.readOnlyHint === true;
    const annotations = {
      ...(config?.title ? { title: config.title } : {}),
      readOnlyHint: readOnly,
      destructiveHint: given.destructiveHint ?? (readOnly ? false : true),
      ...(given.idempotentHint !== undefined ? { idempotentHint: given.idempotentHint } : {}),
      openWorldHint: given.openWorldHint ?? false,
      ...given,
    };
    if (readOnly) annotations.destructiveHint = false;
    return register(name, { ...config, annotations }, handler);
  };
}
