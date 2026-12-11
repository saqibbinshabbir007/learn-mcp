import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { startTestPostgres } from "./test/postgres-server";

// Tests run inside the Workers runtime (workerd), using the same wrangler config
// as production, with a local D1 for auth and a real Postgres for sales data.
// The Postgres is a fresh local cluster with the migrations applied; the Worker
// connects to it as the read-only stockroom_reader role, like on Neon.
export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  const postgres = await startTestPostgres();
  process.env.STOCKROOM_TEST_PGDATA = postgres.dataDir;
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-with-enough-length-0123456789",
            DATABASE_URL: postgres.readerUrl,
            // Test-only bindings, never in the deployed Worker.
            TEST_ADMIN_DATABASE_URL: postgres.adminUrl,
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
