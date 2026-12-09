// Drops the test databases that vitest.config.ts created.
import { stopTestPostgres } from "./postgres-server.ts";

export default function setup() {
  return async () => {
    const databases = process.env.STOCKROOM_TEST_DATABASES;
    if (databases) await stopTestPostgres(databases.split(","));
  };
}
