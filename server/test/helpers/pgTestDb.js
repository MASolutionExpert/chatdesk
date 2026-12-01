/**
 * Postgres-only test database harness.
 *
 * Replaces the old per-file SQLite temp-file bootstrap. Each test file that
 * needs the real DB layer calls `setupPgTestDb(label)` BEFORE dynamically
 * importing `../db.js`:
 *
 *   const __pgDb = await setupPgTestDb("chatSearch");
 *   afterAll(async () => { await dropPgTestDb(__pgDb); });
 *   const { createUser, ... } = await import("../../db.js");
 *
 * The helper provisions a FRESH, uniquely named Postgres database per test
 * file (safe under vitest's parallel workers) and points POSTGRES_URL at it.
 * db.js runs its migrations automatically on import, exactly as in production.
 *
 * The admin connection target comes from TEST_POSTGRES_URL (set by
 * vitest.config.js from the host environment) and defaults to the local
 * sandbox Postgres on port 5433.
 */

import pg from "pg";

const ADMIN_URL =
  process.env.TEST_POSTGRES_URL || "postgres://postgres@127.0.0.1:5433/postgres";

let seq = 0;

function slugify(label) {
  return String(label || "test")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 28);
}

function adminClient() {
  return new pg.Client({ connectionString: ADMIN_URL });
}

export async function setupPgTestDb(label = "test") {
  seq += 1;
  const dbName = [
    "chatdesk_t",
    slugify(label),
    `${process.pid}_${Date.now()}_${seq}`,
  ].join("_");

  const admin = adminClient();
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }

  // NOTE: the host sandbox may leak its own DATABASE_URL (e.g. a file: URL)
  // into every process — it MUST be ignored here. The admin connection and
  // the per-file target are derived from TEST_POSTGRES_URL only.
  const base = ADMIN_URL;
  const target = new URL(base);
  target.pathname = `/${dbName}`;
  target.search = "";

  process.env.DB_CLIENT = "postgres";
  delete process.env.DATABASE_URL;
  process.env.POSTGRES_URL = target.toString();

  return dbName;
}

export async function dropPgTestDb(dbName) {
  if (!dbName) return;
  const admin = adminClient();
  await admin.connect();
  try {
    // WITH (FORCE) terminates any lingering connections from this file's
    // db.js pool — only ever points at THIS file's database.
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } catch {
    // Best-effort: a dropped DB is reclaimed by the sandbox/CI anyway.
  } finally {
    await admin.end();
  }
}

export function getAdminUrl() {
  return ADMIN_URL;
}
