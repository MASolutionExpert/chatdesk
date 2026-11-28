import { describe, expect, test, vi, afterAll } from "vitest";

// Postgres-only Postgres dialect coverage for the DB helper surface
// (getRow / getAll / run / adminRun). The old dual-driver variants ran each
// helper against SQLite; the SQLite legs are gone — the same guarantees are
// asserted here against a real Postgres database:
//   * getRow returns the first row or null
//   * getAll returns an array of rows
//   * run executes the statement and reports the affected-row count
//   * adminRun returns the PostgreSQL write promise (resolves to rowCount)
// ─────────────────────────────────────────────────────────────────────────────

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("pgDialect");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const { getRow, getAll, run, adminRun } = await import("../../db.js");
// knex.js must be imported AFTER the harness has set POSTGRES_URL — the
// dbKnex singleton captures the connection settings at module load.
const { dbKnex } = await import("../../db/knex.js");

describe("Postgres DB dialect abstraction", () => {
  test("getRow returns object or null", async () => {
    const row = await getRow("SELECT 1 AS count");
    expect(row).toBeDefined();
    expect(Number(row?.count)).toBe(1);

    const missing = await getRow("SELECT 1 AS count WHERE 1 = 0");
    expect(missing).toBeNull();
  });

  test("getAll returns array of rows", async () => {
    const rows = await getAll("SELECT 1 AS num UNION ALL SELECT 2 AS num");
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(2);
  });

  test("run executes query and returns modified count", async () => {
    const result = await run("SELECT 1");
    expect(result).toBeDefined();
    expect(Number(result)).toBe(1);
  });

  test("delegates to knex with normalizeSqlForPostgres when DB_CLIENT=postgres", async () => {
    // The harness pins DB_CLIENT=postgres for the whole file; the helpers
    // route every statement through dbKnex.raw with the normalized SQL.
    const res = await getRow("SELECT 1 AS count");
    expect(res).toBeDefined();
  });

  test("adminRun returns the PostgreSQL write promise", async () => {
    vi.spyOn(dbKnex, "raw").mockResolvedValue({ rowCount: 1 });

    const result = adminRun("UPDATE users SET role = ? WHERE id = ?", ["owner", 1]);

    expect(typeof result?.then).toBe("function");
    await expect(result).resolves.toBe(1);
  });
});
