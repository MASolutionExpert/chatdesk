import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";
import { builtinEmbed, BUILTIN_EMBED_DIM } from "../../lib/localEmbedder.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 054: re-embed the builtin knowledge base with the SEMANTIC
// embedder (real PG).
//
// The embedder v2 (Persian light stemmer + concept space) changed what a
// 'builtin' vector MEANS, so every row tagged 'builtin' must be recomputed
// from its stored text — comparing a v1 vector against a v2 vector is
// meaningless. Provider rows are untouched. Re-running is a no-op (the
// embedder is deterministic — same text → same vector).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations054");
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

describe("migration 054 — ai_knowledge semantic re-embed", () => {
  test("recomputes every 'builtin' row from its stored text with the v2 embedder", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 53);

    // A 'builtin' row carrying a STALE v1 vector (the lexical-era shape);
    // a provider row whose vector must NOT be touched; a legacy row with
    // no tag at all (also untouched).
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, question, answer, embedding, dimensions, embedder, created_at)
      VALUES
        ('k-stale', 'qa', 'ساعت کاری', '۸ تا ۱۴', '[1,1,1]', 3, 'builtin', CURRENT_TIMESTAMP::text),
        ('k-provider', 'qa', 'پاسخ انتهایی', 'متن', '[2,2,2]', 3, 'provider:mine', CURRENT_TIMESTAMP::text),
        ('k-null', 'doc', NULL, NULL, '[3,3,3]', 3, NULL, CURRENT_TIMESTAMP::text)
    `);
    // Doc rows embed title + content, not question/answer.
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, title, content, embedding, dimensions, embedder, created_at)
      VALUES ('k-doc', 'doc', 'قیمت‌ها', 'هزینه اشتراک ۱۰۰ تومان است', '[4,4,4]', 3, 'builtin', CURRENT_TIMESTAMP::text)
    `);

    await applyRange(54, 54);

    const rows = await api.migrationContext.getAll(
      "SELECT id, embedding, dimensions, embedder FROM ai_knowledge ORDER BY id",
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    // Builtin rows: re-embedded to the EXACT v2 vector of their text,
    // re-dimensioned to 512, tag preserved.
    expect(byId["k-stale"].embedder).toBe("builtin");
    expect(Number(byId["k-stale"].dimensions)).toBe(BUILTIN_EMBED_DIM);
    const staleVector = JSON.parse(byId["k-stale"].embedding);
    expect(staleVector).toHaveLength(BUILTIN_EMBED_DIM);
    expect(staleVector).toEqual(builtinEmbed("ساعت کاری\n۸ تا ۱۴"));

    expect(byId["k-doc"].embedder).toBe("builtin");
    expect(JSON.parse(byId["k-doc"].embedding)).toEqual(
      builtinEmbed("قیمت‌ها\nهزینه اشتراک ۱۰۰ تومان است"),
    );

    // Provider and untagged rows are untouched.
    expect(byId["k-provider"].embedding).toBe("[2,2,2]");
    expect(Number(byId["k-provider"].dimensions)).toBe(3);
    expect(byId["k-null"].embedding).toBe("[3,3,3]");
  });

  test("the semantic gate holds after the re-embed: the field-report question now matches", async () => {
    // The point of the whole migration: «چه ساعاتی هستید؟» (0.156 on the
    // v1 embedder) must clear the 0.35 lexical gate against the re-embedded
    // row's v2 vector.
    const rows = await api.migrationContext.getAll(
      "SELECT embedding FROM ai_knowledge WHERE id = 'k-stale'",
    );
    const vector = JSON.parse(rows[0].embedding);
    const queryVector = builtinEmbed("چه ساعاتی هستید؟");
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < vector.length; i += 1) {
      dot += vector[i] * queryVector[i];
      na += vector[i] * vector[i];
      nb += queryVector[i] * queryVector[i];
    }
    const score = dot / (Math.sqrt(na) * Math.sqrt(nb));
    expect(score).toBeGreaterThan(0.35);
  });

  test("re-running migration 054 is a no-op (idempotency)", async () => {
    const before = await api.migrationContext.getAll(
      "SELECT id, embedding, dimensions, embedder FROM ai_knowledge ORDER BY id",
    );
    await applyRange(54, 54);
    const after = await api.migrationContext.getAll(
      "SELECT id, embedding, dimensions, embedder FROM ai_knowledge ORDER BY id",
    );
    expect(after).toEqual(before);
  });
});
