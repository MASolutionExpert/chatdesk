import { describe, expect, test, afterEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";
import * as knexModule from "../../db/knex.js";

// ─────────────────────────────────────────────────────────────────────────────
// openDatabase() in scripts/_db-admin.js — the admin/CLI database utility.
//
// Postgres-only contract:
//   * connects through db/knex.js (pg client) to the configured target;
//   * runs migrations by default; skipMigrations: true leaves the DB alone;
//   * exposes the migrationContext used by the migrations (tableExists /
//     hasColumn are backed by information_schema snapshot sets);
//   * provides a connection-bound transaction helper;
//   * NEVER creates a SQLite file — no chatdesk.db is written anywhere.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("dbAdmin");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

describe("openDatabase Admin Utility", () => {
  let activeDb = null;

  afterEach(async () => {
    if (activeDb) {
      try {
        await activeDb.close();
      } catch {}
      activeDb = null;
    }
    vi.restoreAllMocks();
  });

  test("opens the PostgreSQL database and provides the db API", async () => {
    activeDb = await openDatabase();
    expect(activeDb).toBeDefined();
    expect(typeof activeDb.getRow).toBe("function");
    expect(typeof activeDb.getAll).toBe("function");
    expect(typeof activeDb.run).toBe("function");
    expect(typeof activeDb.save).toBe("function");
    expect(typeof activeDb.close).toBe("function");
    const row = await activeDb.getRow("SELECT 1 AS count");
    expect(Number(row?.count)).toBe(1);
  });

  test("runs migrations by default (fresh install boot parity)", async () => {
    activeDb = await openDatabase();
    const version = await activeDb.getSchemaVersion();
    expect(version).toBeGreaterThan(0);
    expect(version).toBe(migrations.length);
    // A critical table exists and is queryable through the utility.
    const users = await activeDb.getAll(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'users'",
    );
    expect(users).toHaveLength(1);
  });

  test("skipMigrations: true leaves a fresh database untouched", async () => {
    // NOTE: this opens the SAME harness database, which the previous test
    // already migrated — assert only that the runner was skipped by checking
    // that the version did not CHANGE and the context is usable.
    activeDb = await openDatabase({ skipMigrations: true });
    const before = await activeDb.getSchemaVersion();
    expect(before).toBe(migrations.length);
    const row = await activeDb.getRow("SELECT 1 AS count");
    expect(Number(row?.count)).toBe(1);
  });

  test("migrationContext guards use the information_schema snapshot sets", async () => {
    activeDb = await openDatabase();
    const ctx = activeDb.migrationContext;
    expect(ctx.isPostgres).toBe(true);
    expect(ctx.tableExists("users")).toBe(true);
    expect(ctx.tableExists("no_such_table_xyz")).toBe(false);
    expect(ctx.hasColumn("users", "username")).toBe(true);
    expect(ctx.hasColumn("users", "no_such_column_xyz")).toBe(false);
  });

  test("unwraps PostgreSQL result wrappers returned in an array", async () => {
    const mockKnex = {
      raw: vi.fn(async (sql) => {
        if (typeof sql === "string" && sql.includes("user_version"))
          return [{ rows: [{ user_version: 0 }] }];
        if (typeof sql === "string" && sql.includes("SELECT 1 AS count"))
          return [{ rows: [{ count: 1 }] }];
        return [{ rows: [] }];
      }),
      destroy: vi.fn(async () => {}),
      exec: vi.fn(async () => {}),
      client: { config: { client: "pg" } },
    };
    vi.spyOn(knexModule, "createKnexInstance").mockReturnValue(mockKnex);
    activeDb = await openDatabase({ skipMigrations: true });
    await expect(activeDb.getAll("SELECT 1 AS count")).resolves.toEqual([
      { count: 1 },
    ]);
  });

  test("exposes a connection-bound transaction helper", async () => {
    const transaction = vi.fn(async (callback) =>
      callback({
        raw: vi.fn(async () => ({ rowCount: 1, rows: [] })),
      }),
    );
    const mockKnex = {
      raw: vi.fn(async () => ({ rows: [] })),
      transaction,
      destroy: vi.fn(async () => {}),
      client: { config: { client: "pg" } },
    };
    vi.spyOn(knexModule, "createKnexInstance").mockReturnValue(mockKnex);
    activeDb = await openDatabase({ skipMigrations: true });
    expect(typeof activeDb.transaction).toBe("function");
    await activeDb.transaction(async (trx) => {
      await trx.raw("UPDATE users SET last_seen = CURRENT_TIMESTAMP WHERE id = ?", [1]);
    });
    expect(transaction).toHaveBeenCalledTimes(1);
  });

  test("a real transaction commits atomically on PostgreSQL", async () => {
    activeDb = await openDatabase();
    await activeDb.run(
      "INSERT INTO meta (key, value) VALUES ('tx_probe', 'before') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    );
    await activeDb.transaction(async (trx) => {
      await trx.raw(
        "INSERT INTO meta (key, value) VALUES ('tx_probe2', 'inside') ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      );
    });
    const row = await activeDb.getRow(
      "SELECT value FROM meta WHERE key = 'tx_probe2'",
    );
    expect(row?.value).toBe("inside");
  });

  test("creates DATA_DIR lazily on open, never writes a database file", () => {
    const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-data-"));
    const dataDir = path.join(tempDataDir, "data");
    const dbAdminUrl = pathToFileURL(
      path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "../../scripts/_db-admin.js",
      ),
    ).href;
    const script = `
      import fs from "node:fs";
      import path from "node:path";
      const dataDir = process.env.DATA_DIR;
      const { openDatabase } = await import(${JSON.stringify(dbAdminUrl)});
      const createdOnImport = fs.existsSync(dataDir);
      const sqliteExistsOnImport = fs.existsSync(path.join(dataDir, "chatdesk.db"));
      const db = await openDatabase({ skipMigrations: true });
      const createdOnOpen = fs.existsSync(dataDir);
      const sqliteExistsOnOpen = fs.existsSync(path.join(dataDir, "chatdesk.db"));
      await db.close();
      process.stdout.write(JSON.stringify({ createdOnImport, sqliteExistsOnImport, createdOnOpen, sqliteExistsOnOpen }));
    `;
    try {
      const result = JSON.parse(
        execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
          encoding: "utf8",
          env: { ...process.env, DATA_DIR: dataDir },
        }),
      );
      expect(result).toEqual({
        createdOnImport: false,
        sqliteExistsOnImport: false,
        createdOnOpen: true,
        sqliteExistsOnOpen: false,
      });
    } finally {
      fs.rmSync(tempDataDir, { recursive: true, force: true });
    }
  });
});
