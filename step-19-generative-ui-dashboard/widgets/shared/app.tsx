// The one place a widget talks to the host. It uses only the standard MCP Apps
// API (@modelcontextprotocol/ext-apps), nothing Claude-only or ChatGPT-only.
import { applyDocumentTheme, useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

export type ToolResult = { structuredContent?: Record<string, unknown>; content?: { type: string; text?: string }[]; isError?: boolean };

export interface Widget<Data, Input> {
  app: App | null;
  /** The structured result of the tool call that opened this widget. */
  data: Data | null;
  /** The arguments the model called the tool with. */
  input: Input | null;
  error: string | null;
}

/** Connects to the host, follows its theme and styles, and receives the tool's input and result. */
export function useWidget<Data, Input = Record<string, unknown>>(name: string): Widget<Data, Input> {
  const [data, setData] = useState<Data | null>(null);
  const [input, setInput] = useState<Input | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { app, error: connectError } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    autoResize: true,
    // Handlers are set before connecting, so the first result is never missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput((params.arguments ?? {}) as Input);
      created.ontoolresult = (result) => {
        if (result.isError) setError(textOf(result as ToolResult) || "The tool reported an error.");
        else setData((result.structuredContent ?? null) as Data | null);
      };
      created.onhostcontextchanged = (context) => {
        if (context.theme) applyDocumentTheme(context.theme);
      };
    },
  });
  useHostStyles(app, app?.getHostContext());
  useEffect(() => {
    const theme = app?.getHostContext()?.theme;
    if (theme) applyDocumentTheme(theme);
  }, [app]);
  return { app, data, input, error: error ?? connectError?.message ?? null };
}

/** Calls one of this server's tools through the host. The server checks the caller's company again, as for any call. */
export async function callTool<T>(app: App, name: string, args: Record<string, unknown>): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  try {
    const result = (await app.callServerTool({ name, arguments: args })) as ToolResult;
    if (result.isError) return { ok: false, message: textOf(result) || `${name} failed.` };
    return { ok: true, data: result.structuredContent as T };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function textOf(result: ToolResult): string {
  return (result.content ?? []).map((part) => part.text ?? "").join(" ").trim();
}

/** Kept for older imports; the library's format.ts is the one to use. */
// Formatting lives in the widget library; re-exported for widgets that import it from here.
export { money } from "../lib/format";

export function mount(element: React.ReactElement): void {
  createRoot(document.getElementById("root")!).render(element);
}
