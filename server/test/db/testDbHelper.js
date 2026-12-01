/**
 * Postgres-only test database helper.
 *
 * Keeps the historical API shape (`createTestDb` / `createRawTestDb` /
 * `migrations`) but provisions a FRESH, uniquely named Postgres database per
 * call via the established harness in ../helpers/pgTestDb.js and opens the
 * real admin DB layer (scripts/_db-admin.js) against it. db.js's migrations
 * run exactly as in production.
 *
 * Every returned handle is ASYNC in Postgres mode — run/getRow/getAll/
 * getSchemaVersion/setSchemaVersion/tableExists/hasColumn all return
 * Promises and must be awaited. close() destroys the knex pool AND drops
 * the scratch database.
 */

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

async function openFreshPgDb(label, { skipMigrations }) {
  const dbName = await setupPgTestDb(label);
  const handle = await openDatabase({ skipMigrations });

  // Augment close(): destroy the pool, then drop this file's scratch DB.
  const originalClose = handle.close;
  let closed = false;
  handle.close = async () => {
    if (closed) return;
    closed = true;
    try {
      await originalClose();
    } catch {}
    await dropPgTestDb(dbName);
  };

  return handle;
}

export async function createTestDb() {
  return openFreshPgDb("testDbHelper", { skipMigrations: false });
}

export async function createRawTestDb() {
  return openFreshPgDb("testDbHelperRaw", { skipMigrations: true });
}

export { migrations };
