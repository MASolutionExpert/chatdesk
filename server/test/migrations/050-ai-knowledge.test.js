import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 050: the ticket AI knowledge base table (real Postgres).
//
//   * a fresh install creates ai_knowledge with the full column set + indexes;
//   * the table is writable with the exact INSERT/SELECT shape the ticket AI
//     service uses (JSON-stringified embedding + dimensions);
//   * re-running the migration is a no-op (idempotency law).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations050");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);
const m50 = () => migrations.find((m) => m.version === 50);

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

async function tableColumns(ctx) {
  const cols = await ctx.getAll(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_knowledge'",
  );
  return cols.map((c) => c.column_name).sort();
}

async function tableIndexes(ctx) {
  const rows = await ctx.getAll(
    "SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'ai_knowledge'",
  );
  return rows.map((r) => r.indexname).sort();
}

describe("migration 050 — ai_knowledge", () => {
  test("creates the knowledge table with the full column set + indexes", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 50);

    expect(await tableColumns(api.migrationContext)).toEqual([
      "answer",
      "chunk_index",
      "content",
      "created_at",
      "dimensions",
      "embedding",
      "id",
      "kind",
      "question",
      "title",
    ]);
    expect(await tableIndexes(api.migrationContext)).toEqual(
      expect.arrayContaining(["idx_ai_knowledge_kind", "idx_ai_knowledge_title"]),
    );
  });

  test("round-trips a knowledge row in the exact shape the service uses", async () => {
    const ctx = api.migrationContext;
    const embedding = JSON.stringify([0.1, 0.2, 0.3]);
    await ctx.db.run(
      `INSERT INTO ai_knowledge
         (id, kind, question, answer, title, content, chunk_index, embedding, dimensions, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP::text)`,
      [
        "k-1",
        "qa",
        "How do I get a refund?",
        "Settings → Billing → Refund.",
        null,
        null,
        null,
        embedding,
        3,
      ],
    );
    const rows = await ctx.getAll("SELECT id, kind, question, embedding, dimensions FROM ai_knowledge");
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe("qa");
    expect(rows[0].dimensions).toBe(3);
    expect(JSON.parse(rows[0].embedding)).toEqual([0.1, 0.2, 0.3]);

    await ctx.db.run("DELETE FROM ai_knowledge WHERE id = ?", ["k-1"]);
    const after = await ctx.getAll("SELECT id FROM ai_knowledge");
    expect(after).toHaveLength(0);
  });

  test("re-running migration 50 is a no-op (idempotent)", async () => {
    await m50().up(api.migrationContext);
    await api.migrationContext.db.run("SELECT 1");
    const cols = await tableColumns(api.migrationContext);
    expect(cols.length).toBe(10);
  });
});
