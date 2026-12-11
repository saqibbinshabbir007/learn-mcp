import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { startTestPostgres } from "./test/postgres-server";

// Tests run inside the Workers runtime (workerd), using the same wrangler config
// as production, with a local D1 for auth and a real Postgres for sales data.
// The Postgres is two fresh databases on a pgvector server (npm run test:db,
// or the CI service container) with the migrations applied. The
// Worker reaches it through a local Hyperdrive binding as stockroom_app, the
// connector role, exactly as it reaches Neon in production.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const postgres = await startTestPostgres();
  process.env.STOCKROOM_TEST_DATABASES = postgres.databases.join(",");
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = postgres.appUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_ENTERPRISE = postgres.enterpriseAppUrl;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // No network and no Cloudflare login in tests or CI: the AI binding is
        // never called, because EMBEDDER=test selects the deterministic embedder.
        remoteBindings: false,
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-with-enough-length-0123456789",
            EMBEDDER: "test",
            CONFIRMATION_SECRET: "test-only-confirmation-secret-0123456789abcdef",
            // Step 20: no Stripe network calls, a test webhook secret, and companies
            // without a plan row on the business plan, so earlier steps' tests are not
            // limited by the free plan. test/billing.test.ts sets each plan it needs.
            STRIPE: "test",
            STRIPE_WEBHOOK_SECRET: "whsec_test_only_0123456789abcdef",
            DEFAULT_PLAN: "business",
            // Test-only bindings, never in the deployed Worker.
            TEST_OWNER_DATABASE_URL: postgres.ownerUrl,
            TEST_APP_DATABASE_URL: postgres.appUrl,
            TEST_SUPERUSER_DATABASE_URL: postgres.superUrl,
            TEST_ENTERPRISE_OWNER_DATABASE_URL: postgres.enterpriseOwnerUrl,
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      // Tests and setup hooks that call many tools or hash passwords can pass the defaults on a busy machine.
      testTimeout: 20_000,
      hookTimeout: 30_000,
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
