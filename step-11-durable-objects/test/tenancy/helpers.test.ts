import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant/context";
import { connectionStringFor } from "../../src/tenant/router";

const ctx: TenantContext = { orgId: "org_a", userId: "user_1", role: "member", clientId: "client", tier: "shared", requestId: "req-1" };

describe("tenant helpers", () => {
  it("starts every KV key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_a:settings");
    expect(tenantKey(ctx, "drafts", "42")).toBe("org:org_a:drafts:42");
    expect(tenantKey({ orgId: "org_b" }, "settings")).not.toBe(tenantKey(ctx, "settings"));
  });

  it("refuses key parts that could make two keys collide or escape the company", () => {
    expect(() => tenantKey(ctx)).toThrow();
    expect(() => tenantKey(ctx, "a:b")).toThrow();
    expect(() => tenantKey(ctx, "")).toThrow();
    expect(() => tenantKey({ orgId: "org_a:settings" }, "x")).toThrow();
    expect(() => tenantKey(ctx, "../other")).toThrow();
  });

  it("names a Durable Object by company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_a:user:user_1");
    expect(() => tenantObjectName({ orgId: "org_a", userId: "x:y" })).toThrow();
  });

  it("builds the envelope background work carries, and nothing more", () => {
    expect(tenantEnvelope(ctx)).toEqual({ orgId: "org_a", userId: "user_1", requestId: "req-1" });
  });
});

describe("the tenant router", () => {
  const routerEnv = env as unknown as Parameters<typeof connectionStringFor>[0];

  it("sends a shared company to the shared database and a dedicated one to its own", () => {
    const shared = connectionStringFor(routerEnv, { tier: "shared", binding: null });
    const dedicated = connectionStringFor(routerEnv, { tier: "dedicated", binding: "HYPERDRIVE_TENANT_ENTERPRISE" });
    expect(shared).toBe((env as unknown as Env).HYPERDRIVE.connectionString);
    expect(dedicated).toBe((env as unknown as Env).HYPERDRIVE_TENANT_ENTERPRISE.connectionString);
    expect(dedicated).not.toBe(shared);
  });

  it("fails closed for a dedicated company whose binding is missing or not a tenant binding", () => {
    expect(() => connectionStringFor(routerEnv, { tier: "dedicated", binding: "HYPERDRIVE_TENANT_NOPE" })).toThrow();
    expect(() => connectionStringFor(routerEnv, { tier: "dedicated", binding: "HYPERDRIVE" })).toThrow();
    expect(() => connectionStringFor(routerEnv, { tier: "dedicated", binding: "DB" })).toThrow();
    expect(() => connectionStringFor(routerEnv, { tier: "dedicated", binding: null })).toThrow();
  });
});
