/**
 * Vitest global setup: sweep any leftover per-file test databases from a
 * previous crashed run. Runs ONCE in the main process before any worker
 * starts, so it is safe to drop everything matching the test-db prefix.
 */

import pg from "pg";

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL || "postgres://postgres@127.0.0.1:5433/postgres";

export default async function globalTeardown() {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  try {
    await admin.connect();
  } catch {
    console.error(
      `[pg-test-setup] Cannot reach test Postgres at ${ADMIN_URL}. ` +
        "Start it and/or set TEST_POSTGRES_URL.",
    );
    await admin.end().catch(() => {});
    process.exit(1);
  }
  try {
    const res = await admin.query(
      "SELECT datname FROM pg_database WHERE datname LIKE 'chatdesk_t_%'",
    );
    for (const row of res.rows) {
      try {
        await admin.query(
          `DROP DATABASE IF EXISTS "${row.datname}" WITH (FORCE)`,
        );
      } catch {}
    }
    if (res.rows.length) {
      console.log(`[pg-test-setup] Dropped ${res.rows.length} stale test database(s).`);
    }
  } finally {
    await admin.end();
  }
}
