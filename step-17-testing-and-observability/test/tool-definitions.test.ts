import { beforeAll, describe, expect, it } from "vitest";
import { mcp } from "./mcp-client";
import { newPerson, type Person } from "./tenancy/people";

// The eval script (npm run evals) reads the tool definitions the model sees
// from evals/tools.json when no staging server is given. This test keeps that
// file equal to what tools/list really returns: if a name, description or
// schema changes, it fails until the snapshot is updated (vitest -u), so the
// evals never run against stale definitions.
let amna: Person;
beforeAll(async () => {
  amna = await newPerson("Amna Aziz");
});

describe("tool definitions for the evals", () => {
  it("match evals/tools.json", async () => {
    const tools = ((await mcp(amna.token, "tools/list")).result?.tools ?? []) as Record<string, unknown>[];
    const definitions = tools
      .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations, _meta: t._meta }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    await expect(JSON.stringify(definitions, null, 2) + "\n").toMatchFileSnapshot("../evals/tools.json");
  });
});
