// Stops and deletes the test Postgres that vitest.config.ts started.
import { stopTestPostgres } from "./postgres-server.ts";

export default function setup() {
  return () => {
    const dataDir = process.env.STOCKROOM_TEST_PGDATA;
    if (dataDir) stopTestPostgres(dataDir);
  };
}
