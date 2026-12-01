import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 052: the `ai_knowledge.embedder` column (real PG).
//
//   * the column exists (nullable TEXT);
//   * rows created BEFORE the migration are backfilled to 'provider' —
//     pre-052 vectors always came from the BYOK embeddings endpoint;
//   * the write shape the ticket AI service uses works:
//       INSERT with an explicit embedder tag + the re-embed UPDATE;
//   * re-running the migration is a no-op (idempotency law).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations052");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);
const m52 = () => migrations.find((m) => m.version === 52);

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

describe("migration 052 — ai_knowledge.embedder", () => {
  test("adds the column and backfills pre-existing rows to 'provider'", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 51);

    // Pre-052 shape: a knowledge row without any embedder tag.
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, question, answer, embedding, dimensions, created_at)
      VALUES ('k-legacy', 'qa', 'old q', 'old a', '[1,2,3]', 3, CURRENT_TIMESTAMP::text)
    `);

    await applyRange(52, 52);

    const cols = await api.migrationContext.getAll(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_knowledge' AND column_name = 'embedder'",
    );
    expect(cols).toHaveLength(1);
    expect(cols[0].is_nullable).toBe("YES");

    const legacyRows = await api.migrationContext.getAll(
      "SELECT embedder FROM ai_knowledge WHERE id = 'k-legacy'",
    );
    expect(legacyRows[0].embedder).toBe("provider");
  });

  test("inserts with an explicit tag and the re-embed UPDATE both work", async () => {
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, question, answer, embedding, dimensions, embedder, created_at)
      VALUES ('k-builtin', 'qa', 'new q', 'new a', '[4,5,6]', 3, 'builtin', CURRENT_TIMESTAMP::text)
    `);
    const rowRows = await api.migrationContext.getAll(
      "SELECT embedder, dimensions FROM ai_knowledge WHERE id = 'k-builtin'",
    );
    expect(rowRows[0].embedder).toBe("builtin");
    expect(Number(rowRows[0].dimensions)).toBe(3);

    // The exact re-embed write shape the service uses.
    await api.migrationContext.db.run(
      "UPDATE ai_knowledge SET embedding = ?, dimensions = ?, embedder = ? WHERE id = ?",
      ["[7,8,9]", 3, "provider:text-embedding-3-small", "k-builtin"],
    );
    const updatedRows = await api.migrationContext.getAll(
      "SELECT embedder FROM ai_knowledge WHERE id = 'k-builtin'",
    );
    expect(updatedRows[0].embedder).toBe("provider:text-embedding-3-small");
  });

  test("re-running migration 052 is a no-op (idempotency)", async () => {
    // Both rows still carry their tags; nothing is reset to NULL/provider.
    await applyRange(52, 52);
    const rows = await api.migrationContext.getAll(
      "SELECT id, embedder FROM ai_knowledge ORDER BY id",
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.embedder]));
    expect(byId["k-legacy"]).toBe("provider");
    expect(byId["k-builtin"]).toBe("provider:text-embedding-3-small");
  });
});
