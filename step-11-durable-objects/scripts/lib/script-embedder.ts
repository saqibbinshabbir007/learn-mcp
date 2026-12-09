// The real embedder for scripts on my machine. With WORKERS_AI_API_TOKEN in
// .env it calls the Workers AI REST API; without it, it borrows a remote AI
// binding from Wrangler (getPlatformProxy), signed in with the Wrangler login
// I deploy with, so no API token has to be stored at all.
import { getPlatformProxy } from "wrangler";
import { workersAiEmbedder, workersAiRestEmbedder, type Embedder } from "../../src/search/embed.ts";

export async function scriptEmbedder(): Promise<{ embedder: Embedder; close: () => Promise<void> }> {
  const { CLOUDFLARE_ACCOUNT_ID: account, WORKERS_AI_API_TOKEN: token } = process.env;
  if (account && token) return { embedder: workersAiRestEmbedder(account, token), close: async () => {} };
  const proxy = await getPlatformProxy<{ AI: Ai }>({ configPath: "scripts/workers-ai.jsonc", remoteBindings: true });
  return { embedder: workersAiEmbedder(proxy.env.AI), close: () => proxy.dispose() };
}
