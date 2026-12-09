// Embeddings: text in, a list of 1,024 numbers out.
//
// The question and the passages must come from the same model. Each model
// places meanings in its own space; comparing a bge-m3 question with passages
// embedded by another model (or the test embedder) compares unrelated numbers.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const DIMENSIONS = 1024;
/** Workers AI takes a batch of texts per call; bge-m3 accepts up to 100. */
const BATCH = 50;

export interface Embedder {
  /** "bge-m3" or "test". Thresholds are tuned per embedder. */
  readonly name: "bge-m3" | "test";
  embed(texts: string[]): Promise<number[][]>;
}

/** Fails loudly unless every vector is the right length and made of real numbers. */
export function checkVectors(vectors: unknown, expected: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`Expected ${expected} embeddings, got ${Array.isArray(vectors) ? vectors.length : typeof vectors}`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Every embedding must have ${DIMENSIONS} numbers; got ${Array.isArray(vector) ? vector.length : typeof vector}`);
    }
  }
  return vectors as number[][];
}

async function inBatches(texts: string[], run: (batch: string[]) => Promise<unknown>): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    out.push(...checkVectors(await run(batch), batch.length));
  }
  return out;
}

/** In the Worker: the AI binding. */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    name: "bge-m3",
    embed: (texts) =>
      inBatches(texts, async (batch) => {
        const result = (await ai.run(EMBEDDING_MODEL, { text: batch })) as { data?: unknown };
        return result.data;
      }),
  };
}

/** On my machine (npm run embed, npm run eval:retrieval): the Workers AI REST API with an API token. */
export function workersAiRestEmbedder(accountId: string, token: string): Embedder {
  return {
    name: "bge-m3",
    embed: (texts) =>
      inBatches(texts, async (batch) => {
        const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${EMBEDDING_MODEL}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ text: batch }),
        });
        const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: { data?: unknown }; errors?: { message: string }[] };
        if (!response.ok || !body.success) {
          throw new Error(`Workers AI returned ${response.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no details"}`);
        }
        return body.result?.data;
      }),
  };
}

// A deterministic embedder for unit tests and CI: no network, no login, the
// same numbers every run. Each word (lower-cased, lightly stemmed, stop words
// dropped) and each pair of neighbouring words adds weight to a few positions
// chosen by a hash. Texts that share words point the same way. It knows
// nothing of meaning ("refund" and "money back" do not match), which is why
// the measured run uses bge-m3.
const STOP_WORDS = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its me my no not of on or our than that the their them then there these they this to up was we what when which who will with without you your".split(" "),
);

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");
}

function hash(text: string, seed: number): number {
  let h = 2166136261 ^ seed;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function testVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP_WORDS.has(w)).map(stem);
  const features = [...words, ...words.slice(1).map((w, i) => `${words[i]}_${w}`)];
  for (const feature of features) {
    for (let k = 0; k < 3; k++) {
      const h = hash(feature, k);
      vector[h % DIMENSIONS]! += h & 1 ? 1 : -1;
    }
  }
  const norm = Math.hypot(...vector) || 1;
  // A tiny constant keeps an empty text from being a zero vector, which cosine distance cannot handle.
  return vector.map((n) => n / norm + 1e-6);
}

export const testEmbedder: Embedder = {
  name: "test",
  embed: async (texts) => checkVectors(texts.map(testVector), texts.length),
};

/** pgvector's text form of a vector, passed as a bind parameter and cast with ::vector. */
export function toSql(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
