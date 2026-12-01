import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// push_subscriptions.message_preview survival (036 conversion + 049 restore).
//
// Migration 036's original table-rebuild path used to drop the column that
// migration 028 had added. On the PostgreSQL-only code path the conversion is
// in-place (no rebuild), so fresh installs keep the column — and migration
// 049 still self-heals any install whose 036 ran with the old buggy code.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations049");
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

async function applyRange(from, to) {
  for (const m of sortedMigrations) {
    if (m.version >= from && m.version <= to) {
      await m.up(api.migrationContext);

      // Flush the context's queued statement chain (sync migrations do not
      // await their own db.run calls).
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
}

async function hasPreviewColumn(ctx) {
  const cols = await ctx.getAll(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'push_subscriptions'",
  );
  return cols.some((c) => c.column_name === "message_preview");
}

const m49 = () => migrations.find((m) => m.version === 49);

describe("push_subscriptions.message_preview survival (036 conversion + 049 restore)", () => {
  test("migration 036's PostgreSQL path preserves message_preview (fresh installs)", async () => {
    await freshContext();
    await applyRange(1, 36);
    expect(await hasPreviewColumn(api.migrationContext)).toBe(true);
  });

  test("migration 049 restores the column on an install whose 036 ran with the old buggy rebuild", async () => {
    await freshContext();
    await applyRange(1, 35);

    // Simulate the OLD 036 bug: the column vanished from push_subscriptions
    // (as the pre-fix table rebuild did), then mark versions 36..48 applied.
    await api.run("ALTER TABLE push_subscriptions DROP COLUMN message_preview");
    // Rebuild the context so hasColumn reflects the dropped column.
    await api.close();
    api = await openDatabase({ skipMigrations: true });
    await applyRange(37, 48);
    expect(await hasPreviewColumn(api.migrationContext)).toBe(false);

    expect(m49()).toBeTruthy();
    await m49().up(api.migrationContext);
    // Sync migrations queue their writes — flush before asserting.
    await api.migrationContext.db.run("SELECT 1");

    expect(await hasPreviewColumn(api.migrationContext)).toBe(true);

    // The write path that used to crash now works. (user_id stays INTEGER in
    // this simulation because migration 036 is skipped by design here; the
    // FK needs a matching users row.)
    await api.migrationContext.db.run(
      `INSERT INTO users (id, username, password_hash) VALUES (1, 'push-user', 'h')`,
    );
    await api.migrationContext.db.run(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, message_preview)
       VALUES (1, 'https://push.example/endpoint-1', 'k', 'a', 1)`,
    );
    const rows = await api.migrationContext.getAll(
      "SELECT user_id, endpoint, message_preview FROM push_subscriptions",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].message_preview).toBe(1);
  });

  test("migration 049 is idempotent", async () => {
    await freshContext();
    await applyRange(1, 48);
    await m49().up(api.migrationContext);
    await api.migrationContext.db.run("SELECT 1");
    // Re-run must not throw (guarded ALTER).
    await m49().up(api.migrationContext);
    await api.migrationContext.db.run("SELECT 1");
    expect(await hasPreviewColumn(api.migrationContext)).toBe(true);
  });
});
