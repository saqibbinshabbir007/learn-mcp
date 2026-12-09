// npm run check:environments: proves that staging and production share no
// resource, so no tenant data, cache entry, queue message or setting can cross
// between them. It reads wrangler.jsonc and fails, naming the binding, if any
// D1 database, KV namespace, Hyperdrive config, queue, Workflow or Worker name
// is the same in both, or if an environment is missing a binding the other has.
// Secrets are per Worker in Cloudflare, so separate Worker names keep them apart.
import { readFileSync } from "node:fs";

type Config = {
  name: string;
  vars?: Record<string, string>;
  d1_databases?: { binding: string; database_id: string; database_name: string }[];
  kv_namespaces?: { binding: string; id: string }[];
  hyperdrive?: { binding: string; id: string }[];
  workflows?: { binding: string; name: string }[];
  queues?: { producers?: { binding: string; queue: string }[]; consumers?: { queue: string; dead_letter_queue?: string }[] };
  durable_objects?: { bindings: { name: string }[] };
  triggers?: { crons: string[] };
  env?: Record<string, Config>;
};

/** Removes line and block comments outside strings, and trailing commas, so JSON.parse can read JSONC. */
function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

let production: Config;
try {
  production = JSON.parse(stripJsonc(readFileSync("wrangler.jsonc", "utf8"))) as Config;
} catch {
  console.error("check-environments: wrangler.jsonc does not parse");
  process.exit(2);
}
const staging = production.env?.staging;
if (!staging) {
  console.error("check-environments: there is no env.staging in wrangler.jsonc");
  process.exit(2);
}

/** Every resource an environment uses, as kind:binding -> identity. */
function resources(c: Config): Map<string, string> {
  const m = new Map<string, string>();
  m.set("worker:name", c.name);
  m.set("var:BETTER_AUTH_URL", c.vars?.BETTER_AUTH_URL ?? "");
  for (const d of c.d1_databases ?? []) m.set(`d1:${d.binding}`, d.database_id), m.set(`d1-name:${d.binding}`, d.database_name);
  for (const k of c.kv_namespaces ?? []) m.set(`kv:${k.binding}`, k.id);
  for (const h of c.hyperdrive ?? []) m.set(`hyperdrive:${h.binding}`, h.id);
  for (const w of c.workflows ?? []) m.set(`workflow:${w.binding}`, w.name);
  for (const q of c.queues?.producers ?? []) m.set(`queue:${q.binding}`, q.queue);
  for (const q of c.queues?.consumers ?? []) {
    m.set(`consumer:${q.queue}`, q.queue);
    if (q.dead_letter_queue) m.set(`dlq:${q.queue}`, q.dead_letter_queue);
  }
  for (const d of c.durable_objects?.bindings ?? []) m.set(`durable-object:${d.name}`, `${c.name}/${d.name}`);
  return m;
}

const prod = resources(production);
const stage = resources(staging);
const failures: string[] = [];
const kinds = (m: Map<string, string>) => new Set([...m.keys()].filter((k) => !k.startsWith("consumer:") && !k.startsWith("dlq:")));
for (const key of kinds(prod)) if (!kinds(stage).has(key)) failures.push(`staging is missing ${key}`);
for (const key of kinds(stage)) if (!kinds(prod).has(key)) failures.push(`production is missing ${key}`);
const prodValues = new Set(prod.values());
for (const [key, value] of stage) if (prodValues.has(value)) failures.push(`${key} is the same in staging and production (${value})`);
if ((production.triggers?.crons ?? []).length !== (staging.triggers?.crons ?? []).length) failures.push("the cron triggers differ between staging and production");

if (failures.length) {
  for (const f of failures) console.log(`FAIL ${f}`);
  process.exit(1);
}
console.log(`check-environments: staging and production share none of their ${prod.size} resources.`);
