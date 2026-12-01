import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 047: retire the "admin" role → operator (PostgreSQL harness).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations047");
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

async function setupDbUpTo46() {
  await freshContext();
  for (const m of sortedMigrations) {
    if (m.version < 47) {
      await m.up(api.migrationContext);

      // Flush the context's queued statement chain (sync migrations do not
      // await their own db.run calls).
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
  return api;
}

const m47 = () => migrations.find((m) => m.version === 47);

describe("Migration 047: retire the 'admin' role → operator", () => {
  test("normalizes every 'admin' account to 'operator' (case-insensitive)", async () => {
    const dbInst = await setupDbUpTo46();
    const ctx = dbInst.migrationContext;

    ctx.db.run(
      `INSERT INTO users (id, username, password_hash, role)
       VALUES
         ('a0000000-0000-4000-8000-000000000001', 'boss',     'x', 'owner'),
         ('a0000000-0000-4000-8000-000000000002', 'deputy',   'x', 'admin'),
         ('a0000000-0000-4000-8000-000000000003', 'chief',    'x', 'ADMIN'),
         ('a0000000-0000-4000-8000-000000000004', 'staff',    'x', 'operator'),
         ('a0000000-0000-4000-8000-000000000005', 'customer', 'x', 'user')`,
    );
    await ctx.db.run("SELECT 1"); // flush

    expect(m47()).toBeTruthy();
    m47().up(ctx);
    await ctx.db.run("SELECT 1"); // sync migrations queue their writes

    const rows = await ctx.getAll("SELECT username, role FROM users ORDER BY username");
    const byName = Object.fromEntries(rows.map((r) => [r.username, r.role]));
    expect(byName.boss).toBe("owner");
    expect(byName.deputy).toBe("operator");
    expect(byName.chief).toBe("operator"); // case-insensitive
    expect(byName.staff).toBe("operator"); // untouched
    expect(byName.customer).toBe("user"); // untouched
  });

  test("is idempotent — a second run is a no-op", async () => {
    const dbInst = await setupDbUpTo46();
    const ctx = dbInst.migrationContext;

    ctx.db.run(
      `INSERT INTO users (id, username, password_hash, role)
       VALUES ('a0000000-0000-4000-8000-000000000002', 'deputy', 'x', 'admin')`,
    );
    await ctx.db.run("SELECT 1");

    m47().up(ctx);
    await ctx.db.run("SELECT 1");
    m47().up(ctx); // re-run
    await ctx.db.run("SELECT 1");

    const rows = await ctx.getAll("SELECT role FROM users");
    expect(rows).toHaveLength(1);
    expect(rows[0].role).toBe("operator");
  });

  test("a NULL/empty role is left untouched", async () => {
    const dbInst = await setupDbUpTo46();
    const ctx = dbInst.migrationContext;

    ctx.db.run(
      `INSERT INTO users (id, username, password_hash, role)
       VALUES
         ('a0000000-0000-4000-8000-000000000001', 'ghost',  'x', ''),
         ('a0000000-0000-4000-8000-000000000002', 'person', 'x', 'user')`,
    );
    await ctx.db.run("SELECT 1");

    m47().up(ctx);
    await ctx.db.run("SELECT 1");

    const rows = await ctx.getAll("SELECT username, role FROM users ORDER BY username");
    // users.role is NOT NULL on PostgreSQL — the empty string stands in for
    // the legacy "unset" role and must be left untouched.
    expect(rows[0].role).toBe("");
    expect(rows[1].role).toBe("user");
  });
});
