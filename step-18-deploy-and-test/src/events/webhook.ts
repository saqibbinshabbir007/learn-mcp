// Webhook delivery helpers (step 15): the URL check, the Standard Webhooks
// signature, and the one place this server makes outbound HTTP calls for events.
//
// A webhook URL comes from a client, so it is untrusted. Before subscribing,
// and again before every delivery, the server checks it itself rather than
// relying on the platform: https only, no user name or password, and a host
// that is not, and does not resolve to, a private, local or link-local
// address. Redirects are never followed, so a public URL cannot bounce a
// delivery to an internal one.

/** Outbound HTTP for events. Tests replace fetch here; nothing else does. */
export const transport: { fetch: (input: string, init?: RequestInit) => Promise<Response> } = {
  fetch: (input, init) => fetch(input, init),
};

const DOH = "https://cloudflare-dns.com/dns-query";
const BLOCKED_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".intranet", ".corp"];

function ipv4Private(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return true; // not a clean address: refuse
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 || // this network, private, loopback, multicast and reserved
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, including cloud metadata at 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // IETF protocol assignments
    (a === 198 && (b === 18 || b === 19)) // benchmarking
  );
}

function ipv6Private(ip: string): boolean {
  const x = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (x === "::" || x === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return ipv4Private(mapped[1]!);
  if (/^::ffff:/.test(x)) return true; // mapped in hex form: refuse rather than decode
  return /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || /^64:ff9b:/.test(x) || /^2001:db8:/.test(x);
}

export function isPrivateAddress(ip: string): boolean {
  return ip.includes(":") ? ipv6Private(ip) : ipv4Private(ip);
}

type DnsAnswer = { Answer?: { type: number; data: string }[] };

/** The host's A and AAAA addresses, over DNS-over-HTTPS. */
async function resolveHost(host: string): Promise<string[]> {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const response = await transport.fetch(`${DOH}?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("dns lookup failed");
    const body = (await response.json()) as DnsAnswer;
    for (const answer of body.Answer ?? []) if (answer.type === 1 || answer.type === 28) addresses.push(answer.data);
  }
  return addresses;
}

/** null when the URL may receive webhooks; otherwise why not, in words a client can act on. */
export async function checkWebhookUrl(raw: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "delivery.url is not a valid URL.";
  }
  if (url.protocol !== "https:") return "delivery.url must use https.";
  if (url.username || url.password) return "delivery.url must not contain a user name or password.";
  if (raw.length > 2048) return "delivery.url is too long.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return "delivery.url must be a public host, not a local one.";
  const literal = /^\[.*\]$/.test(host) || /^[\d.]+$/.test(host) || host.includes(":");
  if (literal) return isPrivateAddress(host) ? "delivery.url must not point to a private or local address." : null;
  if (!host.includes(".")) return "delivery.url must be a public host name.";
  let addresses: string[];
  try {
    addresses = await resolveHost(host);
  } catch {
    return "delivery.url's host could not be looked up. Try again.";
  }
  if (addresses.length === 0) return "delivery.url's host has no address.";
  if (addresses.some(isPrivateAddress)) return "delivery.url resolves to a private or local address.";
  return null;
}

const SECRET = /^whsec_([A-Za-z0-9+/]+={0,2})$/;

/** The secret's key bytes, if it is a valid whsec_ secret of 24 to 64 random bytes. */
export function secretBytes(secret: string): Uint8Array | null {
  const match = SECRET.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** Standard Webhooks signature: v1,base64(HMAC-SHA256(key, id.timestamp.body)). */
export async function sign(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", secretBytes(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${btoa(String.fromCharCode(...new Uint8Array(mac)))}`;
}

/** Sends one signed POST. Never follows a redirect, and gives up after ten seconds. */
export async function postSigned(url: string, secret: string, id: string, body: string, subscriptionId: string): Promise<Response> {
  const timestamp = Math.floor(Date.now() / 1000);
  return transport.fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": await sign(secret, id, timestamp, body),
      "x-mcp-subscription-id": subscriptionId,
      "user-agent": "stockroom-events/1.0",
    },
    body,
  });
}

/** The subscription ID: a hash of who subscribed, where, to what. The same subscription always gets the same ID. */
export async function subscriptionId(orgId: string, userId: string, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const canonical = JSON.stringify([orgId, userId, url, name, Object.keys(args).sort().map((k) => [k, args[k]])]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return `sub_${[...digest.slice(0, 12)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
