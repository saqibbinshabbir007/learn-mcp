import { describe, expect, it } from "vitest";
import { createMetadataFetcher } from "../src/auth/cimd-fetch";

const DOC = "https://chatgpt.com/oauth/client.json";

/** A fake network that records the request and answers with one status. */
function fakeNetwork(status: number) {
  const seen: Request[] = [];
  const fetcher = createMetadataFetcher(async (request) => {
    seen.push(request);
    const body = status === 304 || status === 204 ? null : "{}";
    return new Response(body, { status, headers: status >= 300 && status < 400 ? { location: "https://example.com/" } : {} });
  });
  return { fetcher, seen };
}

describe("client metadata fetcher", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      const { fetcher, seen } = fakeNetwork(status);
      await expect(fetcher(DOC)).rejects.toThrow(/redirect/);
      expect(seen[0]?.redirect).toBe("manual");
    });
  }

  it("passes 304 Not Modified through, so a cached document can be revalidated", async () => {
    const { fetcher } = fakeNetwork(304);
    const response = await fetcher(DOC, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
  });

  it("returns a 200 document", async () => {
    const { fetcher } = fakeNetwork(200);
    expect((await fetcher(DOC)).status).toBe(200);
  });

  it("refuses plain HTTP, other methods and non-public hosts before any request", async () => {
    const { fetcher, seen } = fakeNetwork(200);
    await expect(fetcher("http://chatgpt.com/oauth/client.json")).rejects.toThrow(/HTTPS/);
    await expect(fetcher(DOC, { method: "POST", body: "{}" })).rejects.toThrow(/GET or HEAD/);
    await expect(fetcher("https://127.0.0.1/client.json")).rejects.toThrow(/public/);
    await expect(fetcher("https://10.0.0.5/client.json")).rejects.toThrow(/public/);
    await expect(fetcher("https://169.254.169.254/latest")).rejects.toThrow(/public/);
    await expect(fetcher("https://localhost/client.json")).rejects.toThrow(/public/);
    await expect(fetcher("https://user:pass@chatgpt.com/client.json")).rejects.toThrow(/credentials/);
    expect(seen).toHaveLength(0);
  });
});
