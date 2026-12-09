import { isPublicRoutableHost } from "@better-auth/core/utils/host";

/**
 * Fetches a Client ID Metadata Document (CIMD) for Better Auth's cimd() plugin.
 *
 * When Claude or ChatGPT connects, its client ID is a URL such as
 * https://chatgpt.com/oauth/client.json, and our auth server fetches that URL
 * to learn the client's name and redirect URIs. The URL comes from outside, so
 * this fetch is a server-side request forgery (SSRF) risk and is kept narrow:
 *
 * - HTTPS only, GET or HEAD only.
 * - The host must look public: no localhost, private or link-local IPs and no
 *   cloud metadata names.
 * - Redirects (301, 302, 303, 307, 308) are refused, never followed, so a
 *   public URL cannot bounce the request somewhere private.
 * - 304 Not Modified is passed through, because the plugin revalidates a
 *   cached document with If-None-Match.
 * - A short timeout, so a slow host cannot hold a sign-in open.
 *
 * Better Auth's Node transport also resolves DNS once and pins the address.
 * A Worker cannot do that, but its outbound fetches leave from Cloudflare's
 * network, which cannot reach a private network of ours, so a name that
 * resolves to a private address finds nothing to attack.
 */
export type FetchLike = (request: Request) => Promise<Response>;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 5000;

export function createMetadataFetcher(fetchImpl: FetchLike = (request) => fetch(request)) {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const original = new Request(input, init);
    const url = new URL(original.url);

    if (url.protocol !== "https:") throw new TypeError("Client metadata must be fetched over HTTPS");
    if (original.method !== "GET" && original.method !== "HEAD") {
      throw new TypeError("Client metadata can only be fetched with GET or HEAD");
    }
    if (url.username || url.password) throw new TypeError("Client metadata URL must not contain credentials");
    if (!isPublicRoutableHost(url.hostname)) {
      throw new TypeError("Client metadata host must be a public address");
    }

    const request = new Request(original, {
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
    const response = await fetchImpl(request);

    if (REDIRECT_STATUSES.has(response.status)) {
      throw new TypeError(`Client metadata request was redirected (${response.status}); redirects are not followed`);
    }
    return response;
  };
}

export const fetchClientMetadataResource = createMetadataFetcher();
