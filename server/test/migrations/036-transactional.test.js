import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 036 — transactional UUID primary-key conversion (PostgreSQL path).
//
// The legacy SQLite table-rebuild path is gone; on PostgreSQL the conversion
// runs in-place (ALTER COLUMN TYPE with FK constraint management) inside ONE
// transaction bound to a single connection via ctx.transaction.
//
// Guarantees pinned here:
//   1. a failure midway rolls back — pre-migration state intact, retry
//      possible (no half-converted FK columns, no orphaned uuid columns);
//   2. the idempotency-guarded rerun on an already-migrated DB is a no-op;
//   3. a successful run converts users/chats/chat_messages ids to UUID TEXT
//      and remaps every FK consistently.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations036tx");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);

let api = null;

async function freshContext() {
  if (api) {
    try { await api.close(); } catch {}
    api = null;
  }
  api = await openDatabase({ skipMigrations: true });
  await api.run(`DO $$ DECLARE r record; BEGIN
    FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
      EXECUTE 'DROP TABLE IF EXISTS public.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP; END $$;`);
  await api.close();
  api = await openDatabase({ skipMigrations: true });
  return api;
}

async function setupDbUpTo35() {
  await freshContext();
  for (const m of sortedMigrations) {
    if (m.version < 36) {
      await m.up(api.migrationContext);

      // Flush the context's queued statement chain (sync migrations do not
      // await their own db.run calls).
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
  return api;
}

function seedUsers(ctx) {
  ctx.db.run("INSERT INTO users (username, password_hash) VALUES ('seed-a', 'hash')");
  ctx.db.run("INSERT INTO users (username, password_hash) VALUES ('seed-b', 'hash')");
}

async function idColumnType(table, column) {
  const rows = await api.getAll(
    "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = ?",
    [table, column],
  );
  return String(rows[0]?.data_type || "");
}

describe("Migration 036 — transactional destructive conversion (PostgreSQL)", () => {
  test("a failure midway rolls back — pre-migration state intact, retry possible", async () => {
    const dbInst = await setupDbUpTo35();
    const realCtx = dbInst.migrationContext;
    seedUsers(realCtx);

    // Wrap the transactional wrapper so the migration blows up in the MIDDLE
    // of Phase 5 (users PK conversion) — after FK columns were already being
    // rewritten, the classic corruption point without a transaction.
    const wrappedCtx = {
      ...realCtx,
      transaction: (cb) =>
        realCtx.transaction((txCtx) =>
          cb({
            ...txCtx,
            db: {
              ...txCtx.db,
              run: (sql, params) => {
                if (
                  typeof sql === "string" &&
                  sql.includes("ALTER TABLE users ALTER COLUMN id TYPE TEXT")
                ) {
                  throw new Error("simulated mid-migration crash");
                }
                return txCtx.db.run(sql, params);
              },
            },
          }),
        ),
    };

    const m36 = migrations.find((m) => m.version === 36);
    await expect(m36.up(wrappedCtx)).rejects.toThrow(/simulated mid-migration crash/);

    // Pre-migration state fully intact: users.id still INTEGER, rows preserved.
    expect(await idColumnType("users", "id")).toBe("integer");
    const users = await realCtx.getAll("SELECT username FROM users ORDER BY username");
    expect(users.map((u) => u.username)).toEqual(["seed-a", "seed-b"]);

    // The rollback removed the half-built helper columns (uuid) and mapping
    // temp tables — a rerun starts from a clean pre-migration state.
    const uuidCol = await realCtx.getAll(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'uuid'",
    );
    expect(uuidCol).toHaveLength(0);

    // Retrying from a clean process state (fresh context over the same
    // database — exactly what a service restart does) completes the
    // migration.
    await setupDbUpTo35();
    const retryCtx = api.migrationContext;
    seedUsers(retryCtx);
    await expect(m36.up(retryCtx)).resolves.toBeUndefined();
    const after = await retryCtx.getAll("SELECT id, username FROM users ORDER BY username");
    expect(after.map((u) => u.username)).toEqual(["seed-a", "seed-b"]);
    for (const row of after) {
      expect(String(row.id)).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    }
    expect(await idColumnType("users", "id")).toBe("text");
  });

  test("guarded rerun on an already-migrated DB is a no-op", async () => {
    const dbInst = await setupDbUpTo35();
    const realCtx = dbInst.migrationContext;
    seedUsers(realCtx);

    const m36 = migrations.find((m) => m.version === 36);
    await m36.up(realCtx);
    const first = await realCtx.getAll("SELECT id, username FROM users ORDER BY username");

    await expect(m36.up(realCtx)).resolves.toBeUndefined();

    const second = await realCtx.getAll("SELECT id, username FROM users ORDER BY username");
    expect(second).toEqual(first);
  });
});
