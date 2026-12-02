import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 056: ai_knowledge.department_id (review S7) — real PG.
//
// The column must exist as a nullable INTEGER (matching departments.id /
// tickets.department_id), indexed, with every pre-existing row GLOBAL
// (department_id NULL). Re-running is a no-op.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations056");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);

let api = null;

afterAll(async () => {
  if (api) {
    try {
      await api.close();
    } catch {}
  }
});

async function applyRange(from, to) {
  for (const m of sortedMigrations) {
    if (m.version >= from && m.version <= to) {
      await m.up(api.migrationContext);
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
}

describe("migration 056 — ai_knowledge department_id", () => {
  test("adds a nullable indexed department_id and keeps existing rows global", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 55);

    // Pre-056 rows: global knowledge only.
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, question, answer, embedding, dimensions, embedder, created_at)
      VALUES
        ('k-old-1', 'qa', 'ساعت کاری چیست؟', '۸ تا ۱۴', '[1,2,3]', 3, 'builtin', CURRENT_TIMESTAMP::text),
        ('k-old-2', 'doc', NULL, NULL, 'پاسخ', NULL, 'builtin', CURRENT_TIMESTAMP::text)
    `);

    await applyRange(56, 56);

    const col = (await api.migrationContext.getAll(
      "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'ai_knowledge' AND column_name = 'department_id'",
    )) || [];
    expect(col).toHaveLength(1);
    expect(col[0].data_type).toBe("integer");
    expect(col[0].is_nullable).toBe("YES");

    const rows = (await api.migrationContext.getAll(
      "SELECT id, department_id FROM ai_knowledge ORDER BY id",
    )) || [];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.department_id).toBeNull(); // existing rows stay GLOBAL
    }

    const idx = (await api.migrationContext.getAll(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'ai_knowledge' AND indexname = 'idx_ai_knowledge_department'",
    )) || [];
    expect(idx).toHaveLength(1);

    // Idempotency: re-running must not throw or duplicate anything.
    await applyRange(56, 56);
    const after = (await api.migrationContext.getAll(
      "SELECT COUNT(*) AS n FROM ai_knowledge",
    )) || [];
    expect(Number(after[0].n)).toBe(2);
  });
});
