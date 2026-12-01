import { describe, expect, test, afterEach } from "vitest";
import { createRawTestDb, createTestDb, migrations } from "./testDbHelper.js";

// Postgres mode: every helper call returns a Promise — await everything.
// Sync-style migration bodies queue their writes on the context's statement
// chain, so flush it before asserting/advancing the schema version.
async function flushContext(migrationContext) {
  await migrationContext.db.run("SELECT 1");
}

describe("Database Migrations Integration", () => {
  let activeDb = null;

  afterEach(async () => {
    if (activeDb) {
      try {
        await activeDb.close();
      } catch {}
      activeDb = null;
    }
  });

  test("applies all migrations sequentially from version 0 to latest", async () => {
    activeDb = await createRawTestDb();
    expect(await activeDb.getSchemaVersion()).toBe(0);

    const sortedMigrations = [...migrations].sort(
      (a, b) => a.version - b.version,
    );
    expect(sortedMigrations.length).toBe(migrations.length);

    let expectedVersion = 0;
    for (const migration of sortedMigrations) {
      await migration.up(activeDb.migrationContext);
      await flushContext(activeDb.migrationContext);
      await activeDb.setSchemaVersion(migration.version);
      expectedVersion = migration.version;
      expect(await activeDb.getSchemaVersion()).toBe(expectedVersion);
    }

    expect(await activeDb.getSchemaVersion()).toBe(
      sortedMigrations[sortedMigrations.length - 1].version,
    );
  });

  test("migration idempotency: running migrations twice on the same DB instance does not fail", async () => {
    activeDb = await createTestDb();
    const initialVersion = await activeDb.getSchemaVersion();
    const latestVersion = Math.max(...migrations.map((m) => m.version));
    expect(initialVersion).toBe(latestVersion);

    const sortedMigrations = [...migrations].sort(
      (a, b) => a.version - b.version,
    );

    // Run all migration up functions a second time
    for (const migration of sortedMigrations) {
      await migration.up(activeDb.migrationContext);
      await flushContext(activeDb.migrationContext);
    }

    expect(await activeDb.getSchemaVersion()).toBe(latestVersion);
  });
});
