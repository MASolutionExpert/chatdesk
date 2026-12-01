import { describe, expect, test, beforeEach, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";
import { createPermissionService } from "../../lib/permissionService.js";
import { ALL_PERMISSION_KEYS } from "../../lib/permissions.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 048: role_permissions override table (PostgreSQL harness) +
// the permission service it backs, exercised against the real database.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations048");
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

async function setupDbUpTo47() {
  await freshContext();
  for (const m of sortedMigrations) {
    if (m.version < 48) {
      await m.up(api.migrationContext);

      // Flush the context's queued statement chain (sync migrations do not
      // await their own db.run calls).
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
  return api;
}

const m48 = () => migrations.find((m) => m.version === 48);

describe("Migration 048: role_permissions override table", () => {
  test("creates the override table + unique index", async () => {
    const dbInst = await setupDbUpTo47();
    const ctx = dbInst.migrationContext;
    expect(m48()).toBeTruthy();
    await m48().up(ctx);

    const tables = await ctx.getAll(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'role_permissions'",
    );
    expect(tables).toHaveLength(1);

    // Unique (role, permission) pair:
    ctx.db.run(
      `INSERT INTO role_permissions (role, permission, allowed, updated_at)
       VALUES ('operator', 'ticket.refer', 0, '2025-01-01')`,
    );
    await ctx.db.run("SELECT 1");
    await expect(
      ctx.db.run(
        `INSERT INTO role_permissions (role, permission, allowed)
         VALUES ('operator', 'ticket.refer', 1)`,
      ),
    ).rejects.toThrow();
  });

  test("is idempotent — a second run is a no-op", async () => {
    const dbInst = await setupDbUpTo47();
    const ctx = dbInst.migrationContext;
    await m48().up(ctx);
    await m48().up(ctx); // re-run
    const rows = await ctx.getAll(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'role_permissions'",
    );
    expect(rows).toHaveLength(1);
  });
});

describe("permission service (real PostgreSQL via knex)", () => {
  beforeEach(async () => {
    // Clean slate of overrides for every service test.
    await api.run("DELETE FROM role_permissions");
  });

  test("owner short-circuits to full access without any DB hit", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    for (const key of ALL_PERMISSION_KEYS) {
      expect(await service.isAllowed("owner", key)).toBe(true);
    }
    expect(await service.isAllowed("owner", "future.unknown")).toBe(true);
    expect(await service.getAllowedKeys("owner")).toEqual(ALL_PERMISSION_KEYS);
  });

  test("no overrides → registry defaults", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    expect(await service.isAllowed("operator", "ticket.refer")).toBe(true);
    expect(await service.isAllowed("user", "ticket.refer")).toBe(false);
    expect(await service.isAllowed("operator", "dm.message.delete_any")).toBe(false);
    const allowed = await service.getAllowedKeys("user");
    expect(allowed).toContain("dm.send");
    expect(allowed).not.toContain("ticket.refer");
    expect(allowed).not.toContain("dm.message.delete_any");
  });

  test("setOverride stores, flips and resets; cache invalidates eagerly", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    // Grant ticket.refer to the user role:
    expect(
      await service.setOverride({ role: "user", permission: "ticket.refer", allowed: true }),
    ).toBe(true);
    expect(await service.isAllowed("user", "ticket.refer")).toBe(true);
    // Re-set to false:
    expect(
      await service.setOverride({ role: "user", permission: "ticket.refer", allowed: false }),
    ).toBe(false);
    expect(await service.isAllowed("user", "ticket.refer")).toBe(false);
    // Reset (null) → back to the registry default:
    expect(
      await service.setOverride({ role: "user", permission: "ticket.refer", allowed: null }),
    ).toBe(false);
    expect(await service.listOverrides()).toEqual([]);
  });

  test("disabling a default-on permission sticks", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    expect(await service.setOverride({ role: "user", permission: "dm.send", allowed: false })).toBe(false);
    expect(await service.isAllowed("user", "dm.send")).toBe(false);
    expect(await service.isAllowed("operator", "dm.send")).toBe(true); // per-role isolation
  });

  test("getMatrix exposes default/override/effective per configurable role", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    await service.setOverride({ role: "operator", permission: "ticket.delete", allowed: true });
    const matrix = await service.getMatrix();
    expect(matrix.roles).toEqual(["operator", "user"]);
    const entry = matrix.permissions.find((p) => p.key === "ticket.delete");
    expect(entry.roles.operator).toEqual({ default: false, override: true, effective: true });
    expect(entry.roles.user).toEqual({ default: false, override: null, effective: false });
  });

  test("setOverride validates role and permission", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    await expect(
      service.setOverride({ role: "owner", permission: "dm.send", allowed: false }),
    ).rejects.toThrow(/not configurable/);
    await expect(
      service.setOverride({ role: "user", permission: "made.up", allowed: true }),
    ).rejects.toThrow(/Unknown permission/);
  });

  test("unknown permission keys resolve to deny for non-owner roles", async () => {
    const service = createPermissionService({
      getAll: api.getAll,
      run: api.run,
      knex: api.db,
    });
    expect(await service.isAllowed("user", "future.unknown")).toBe(false);
    expect(await service.isAllowed("operator", "future.unknown")).toBe(false);
  });
});
