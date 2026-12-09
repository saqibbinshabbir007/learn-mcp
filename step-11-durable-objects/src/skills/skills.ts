// Skills over MCP (io.modelcontextprotocol/skills), served with the SDK's own
// extension. The SDK answers skills/list, skills/get and resources/read for
// skill:// URIs, and checks every file against its published digest. We decide
// two things: which skills this caller may see (a SkillSource built for one
// request, from the verified tenant context) and the cache scope (private).
import type { McpServer } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { getSettings } from "../company/settings";
import type { TenantContext } from "../tenant/context";
import type { TenantDb } from "../tenant/router";
import reviewSkill from "./monthly-sales-review/SKILL.md";
import reviewTemplate from "./monthly-sales-review/references/narrative-template.md";
import { getPlaybook, renderPlaybookSkill } from "./playbook";

export const SKILL_BASE_URI = "skill://stockroom/";

/** The shared skill: the same files for every company, and no company data in them. */
const SHARED: Record<string, Record<string, string>> = {
  "monthly-sales-review": { "SKILL.md": reviewSkill, "references/narrative-template.md": reviewTemplate },
};

/** Builds the skills one caller may see. Called once per request, after the tenant context is resolved. */
export function tenantSkillSource(ctx: TenantContext, db: TenantDb, cache: KVNamespace): SkillSource {
  // Built at most once per request: the shared skills plus this company's playbook, if it has one.
  let catalog: Promise<Map<string, { files: Record<string, string>; entry: Awaited<ReturnType<typeof skillEntry>> }>> | undefined;
  const load = () =>
    (catalog ??= (async () => {
      const skills: Record<string, Record<string, string>> = { ...SHARED };
      const playbook = await getPlaybook(ctx, db);
      if (playbook) {
        const { settings } = await getSettings(cache, ctx, db);
        skills["company-playbook"] = { "SKILL.md": renderPlaybookSkill(playbook, settings.currency) };
      }
      const map = new Map<string, { files: Record<string, string>; entry: Awaited<ReturnType<typeof skillEntry>> }>();
      for (const [name, files] of Object.entries(skills)) {
        // The digests come from the content, so a changed playbook is a changed skill for the client.
        const entry = await skillEntry(name, files, { baseUri: SKILL_BASE_URI });
        map.set(name, { files, entry });
      }
      return map;
    })());

  // "skill://stockroom/<skill>/<path>" becomes [skill, path].
  const parse = (uri: string): [string, string] | null => {
    if (!uri.startsWith(SKILL_BASE_URI)) return null;
    const rest = uri.slice(SKILL_BASE_URI.length);
    const slash = rest.indexOf("/");
    return slash > 0 ? [rest.slice(0, slash), rest.slice(slash + 1)] : null;
  };

  return {
    async list() {
      return { skills: [...(await load()).values()].map((skill) => skill.entry) };
    },
    async get(uri) {
      const parts = parse(uri);
      return parts && parts[1] === "SKILL.md" ? (await load()).get(parts[0])?.entry : undefined;
    },
    async read(uri) {
      const parts = parse(uri);
      if (!parts) return undefined;
      const text = (await load()).get(parts[0])?.files[parts[1]];
      return text === undefined ? undefined : { text, mimeType: "text/markdown" };
    },
  };
}

/** Attaches the skills extension to this request's server. Per-company content, so nothing may be cached as public. */
export function registerSkills(server: McpServer, ctx: TenantContext, db: TenantDb, cache: KVNamespace): void {
  new SkillsExtension({
    source: tenantSkillSource(ctx, db, cache),
    baseUri: SKILL_BASE_URI,
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  }).attach(server);
}
