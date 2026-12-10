// npm run evals: the automated eval for Stockroom Inventory, in two parts.
//
// 1. Choice only. Reads the tool definitions the model sees, from the staging
//    server's tools/list (EVAL_SERVER_URL and EVAL_TOKEN) or, without them,
//    from evals/tools.json (kept equal to tools/list by a test). Sends each of
//    the 25 prompts in evals/prompts.json (a stockroom worker and a manager) to the Claude API with those tools,
//    and checks which tool and arguments the model chooses. Nothing runs.
// 2. Connector run (only with EVAL_SERVER_URL and EVAL_TOKEN). Sends the
//    read-only prompts with the staging server attached through the Claude
//    API's MCP connector, which really calls the tools, and checks the tool
//    the model called. Write tools stay out, and the connector returns no
//    widgets, so widgets are checked in the manual pass.
//
// Release gate (step 18): with EVAL_MIN_PASS set (for example 0.9), the script
// exits 1 when the share of prompts with the right tool falls below it, so CI
// blocks the production approval.
//
// Needs ANTHROPIC_API_KEY in .dev.vars (or the environment). It costs a
// little per run: the tool definitions are cached, so most of each request
// is read from the cache. Results go to evals/results/<date>-<part>.md.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown>; _meta?: { ui?: { resourceUri?: string } } };
type Expect = { tool: string; args: Record<string, unknown>; widget: string | null };
type Prompt = { id: number; role: string; prompt: string; expect: Expect; also?: string[]; read_only: boolean };
type Block = { type: string; name?: string; input?: Record<string, unknown>; text?: string };

const MODEL = process.env.EVAL_MODEL ?? "claude-sonnet-5-5";
const SYSTEM =
  "You are the assistant in Stockroom Inventory. The user works in the stockroom of a small distributor in Pakistan. Today is 2026-12-09. Use the tools to answer; choose the single best tool for the request first.";

function devVar(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  try {
    const line = readFileSync(".dev.vars", "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
    return line?.slice(name.length + 1).trim().replace(/^"|"$/g, "") || undefined;
  } catch {
    return undefined;
  }
}

const apiKey = devVar("ANTHROPIC_API_KEY");
const serverUrl = devVar("EVAL_SERVER_URL");
const token = devVar("EVAL_TOKEN");
if (!apiKey) {
  console.error("evals: ANTHROPIC_API_KEY is not set in .dev.vars or the environment.");
  process.exit(2);
}

async function claude(body: Record<string, unknown>, beta?: string): Promise<{ content: Block[]; usage: Record<string, number> }> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey!, "anthropic-version": "2023-06-01", ...(beta ? { "anthropic-beta": beta } : {}) },
      body: JSON.stringify(body),
    });
    if (response.ok) return (await response.json()) as { content: Block[]; usage: Record<string, number> };
    if ((response.status === 429 || response.status >= 500) && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      continue;
    }
    // The body is the API's error message; it never contains the key.
    throw new Error(`Claude API ${response.status}: ${(await response.text()).slice(0, 300)}`);
  }
}

async function stagingTools(): Promise<Tool[]> {
  const response = await fetch(serverUrl!, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } } }),
  });
  if (!response.ok) throw new Error(`tools/list on the staging server returned ${response.status}`);
  const text = await response.text();
  const json = JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return json.result.tools as Tool[];
}

/** True when every expected argument is present with the same value (strings compared case-insensitively). */
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown> = {}): boolean {
  return Object.entries(expected).every(([key, value]) => {
    const got = actual[key];
    if (typeof value === "string" && typeof got === "string") return got.toLowerCase() === value.toLowerCase();
    return JSON.stringify(got) === JSON.stringify(value);
  });
}

let lastToolPassRate = 0;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

async function choiceOnly(prompts: Prompt[], tools: Tool[], source: string) {
  const definitions = tools.map((t, i) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema,
    // Cache the whole tool list: every prompt reuses it.
    ...(i === tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
  }));
  const widgetOf = new Map(tools.map((t) => [t.name, t._meta?.ui?.resourceUri ?? null]));
  const rows: string[] = [];
  let toolPass = 0;
  let argPass = 0;
  for (const p of prompts) {
    const reply = await claude({ model: MODEL, max_tokens: 1024, system: SYSTEM, tools: definitions, messages: [{ role: "user", content: p.prompt }] });
    const call = reply.content.find((b) => b.type === "tool_use");
    const chosen = call?.name ?? "(no tool)";
    const rightTool = chosen === p.expect.tool || (p.also ?? []).includes(chosen);
    const rightArgs = chosen === p.expect.tool ? argsMatch(p.expect.args, call?.input) : rightTool;
    if (rightTool) toolPass++;
    if (rightTool && rightArgs) argPass++;
    const widget = widgetOf.get(chosen) ?? null;
    rows.push(
      `| ${p.id} | ${p.role} | ${cell(p.prompt).slice(0, 80)} | ${p.expect.tool} | ${chosen} | ${cell(JSON.stringify(call?.input ?? {})).slice(0, 90)} | ${widget ?? "none"} | ${rightTool && rightArgs ? "pass" : rightTool ? "tool ok, args differ" : "FAIL"} |`,
    );
    console.log(`${p.id}: ${chosen} ${rightTool && rightArgs ? "pass" : "FAIL"}`);
  }
  lastToolPassRate = toolPass / prompts.length;
  return {
    summary: `Tool right: ${toolPass}/${prompts.length}. Tool and arguments right: ${argPass}/${prompts.length}. Model ${MODEL}. Tools from ${source}.`,
    table: ["| # | Role | Prompt | Expected tool | Chosen tool | Arguments | Widget | Result |", "| --- | --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n"),
  };
}

async function connectorRun(prompts: Prompt[]) {
  const rows: string[] = [];
  let pass = 0;
  for (const p of prompts.filter((x) => x.read_only)) {
    const reply = await claude(
      {
        model: MODEL,
        max_tokens: 2048,
        system: SYSTEM,
        mcp_servers: [{ type: "url", url: serverUrl, name: "stockroom", authorization_token: token }],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom" }],
        messages: [{ role: "user", content: p.prompt }],
      },
      "mcp-client-2025-11-20",
    );
    const used = reply.content.filter((b) => b.type === "mcp_tool_use").map((b) => b.name!);
    const ok = used.includes(p.expect.tool) || used.some((u) => (p.also ?? []).includes(u));
    const errored = reply.content.some((b) => b.type === "mcp_tool_result" && (b as { is_error?: boolean }).is_error);
    if (ok && !errored) pass++;
    rows.push(`| ${p.id} | ${cell(p.prompt).slice(0, 80)} | ${p.expect.tool} | ${used.join(", ") || "(none)"} | ${errored ? "tool error" : "ok"} | ${ok && !errored ? "pass" : "FAIL"} |`);
    console.log(`${p.id}: ${used.join(", ")} ${ok && !errored ? "pass" : "FAIL"}`);
  }
  return {
    summary: `Read-only prompts that called the expected tool without an error: ${pass}/${rows.length}. Model ${MODEL}.`,
    table: ["| # | Prompt | Expected tool | Tools called | Tool result | Result |", "| --- | --- | --- | --- | --- | --- |", ...rows].join("\n"),
  };
}

// EVAL_SET picks another prompt file; the default is evals/prompts.json.
const set = devVar("EVAL_SET") ?? "evals/prompts.json";
const setName = set.replace(/^.*\//, "").replace(/\.json$/, "");
// A set is either a plain array of prompts or { about, prompts } like step 20's.
const parsed = JSON.parse(readFileSync(set, "utf8")) as Prompt[] | { prompts: Prompt[] };
const prompts = Array.isArray(parsed) ? parsed : parsed.prompts;
const live = Boolean(serverUrl && token);
const tools = live ? await stagingTools() : (JSON.parse(readFileSync("evals/tools.json", "utf8")) as Tool[]);
const date = new Date().toISOString().slice(0, 10);
mkdirSync("evals/results", { recursive: true });

const choice = await choiceOnly(prompts, tools, live ? "the staging server's tools/list" : "evals/tools.json");
writeFileSync(`evals/results/${date}-${setName}-choice.md`, `# Choice-only eval (${setName}), ${date}\n\n${choice.summary}\n\n${choice.table}\n`);
console.log(choice.summary);

if (live) {
  const run = await connectorRun(prompts);
  writeFileSync(`evals/results/${date}-${setName}-connector.md`, `# Connector run (${setName}), ${date}\n\n${run.summary}\n\n${run.table}\n`);
  console.log(run.summary);
} else {
  console.log("Connector run skipped: set EVAL_SERVER_URL and EVAL_TOKEN in .dev.vars to run it against the staging server.");
}

const minPass = Number(devVar("EVAL_MIN_PASS") ?? "0");
if (minPass > 0 && lastToolPassRate < minPass) {
  console.error(`evals: the tool pass rate ${lastToolPassRate.toFixed(2)} is below EVAL_MIN_PASS ${minPass}; the release is blocked.`);
  process.exit(1);
}
