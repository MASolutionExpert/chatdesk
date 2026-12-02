import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";
import { builtinEmbed, BUILTIN_EMBEDDER_TAG, BUILTIN_EMBED_DIM } from "../../lib/localEmbedder.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 055: unify the whole knowledge base under the BUILTIN embedder
// (real PG).
//
// 2.0.0-dev.9 removed the provider-embeddings path: embedderTag() is now a
// constant, so rows still tagged 'provider:*' / bare 'provider' / NULL would
// be invisible to retrieval FOREVER. This migration re-embeds every non-
// builtin row from its stored text and re-tags it 'builtin'. Rows already
// 'builtin' are untouched. Re-running is a no-op (deterministic embedder).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations055");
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

describe("migration 055 — ai_knowledge builtin unify", () => {
  test("re-embeds every provider/NULL row from stored text and re-tags it builtin", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 54);

    // A provider-model row (dev.8-era tag), a legacy bare-'provider' row
    // (migration 052 backfill shape), a bare-NULL row (pre-052 shape) and
    // a QA row carrying provider vectors — ALL must come out builtin.
    // The already-builtin row must NOT be touched (its vector is a marker
    // the builtin embedder would never produce from that text).
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, question, answer, embedding, dimensions, embedder, created_at)
      VALUES
        ('k-provider-model', 'qa', 'ساعت کاری چیست؟', '۸ تا ۱۴', '[9,9,9]', 3, 'provider:text-embedding-3-small', CURRENT_TIMESTAMP::text),
        ('k-provider-bare', 'qa', 'پرداخت آنلاین دارید؟', 'درگاه بانکی فعال است', '[8,8,8]', 3, 'provider', CURRENT_TIMESTAMP::text),
        ('k-null', 'doc', NULL, NULL, '[7,7,7]', 3, NULL, CURRENT_TIMESTAMP::text)
    `);
    await api.migrationContext.db.run(`
      INSERT INTO ai_knowledge (id, kind, title, content, embedding, dimensions, embedder, created_at)
      VALUES
        ('k-doc-provider', 'doc', 'گارانتی', 'همهٔ کالاها ۱۸ ماه گارانتی دارند', '[6,6,6]', 3, 'provider:old', CURRENT_TIMESTAMP::text),
        ('k-builtin', 'qa', 'mark', 'untouched marker', '[5,5,5]', 3, 'builtin', CURRENT_TIMESTAMP::text)
    `);

    await applyRange(55, 55);

    const rows = await api.migrationContext.getAll(
      "SELECT id, embedding, dimensions, embedder FROM ai_knowledge",
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    // Every former provider/NULL row: the EXACT builtin vector of its
    // stored text, 512 dimensions, tag 'builtin'.
    expect(byId["k-provider-model"].embedder).toBe(BUILTIN_EMBEDDER_TAG);
    expect(Number(byId["k-provider-model"].dimensions)).toBe(BUILTIN_EMBED_DIM);
    expect(JSON.parse(byId["k-provider-model"].embedding)).toEqual(
      builtinEmbed("ساعت کاری چیست؟\n۸ تا ۱۴"),
    );

    expect(byId["k-provider-bare"].embedder).toBe(BUILTIN_EMBEDDER_TAG);
    expect(JSON.parse(byId["k-provider-bare"].embedding)).toEqual(
      builtinEmbed("پرداخت آنلاین دارید؟\nدرگاه بانکی فعال است"),
    );

    // Doc rows embed title + content.
    expect(byId["k-doc-provider"].embedder).toBe(BUILTIN_EMBEDDER_TAG);
    expect(JSON.parse(byId["k-doc-provider"].embedding)).toEqual(
      builtinEmbed("گارانتی\nهمهٔ کالاها ۱۸ ماه گارانتی دارند"),
    );

    expect(byId["k-null"].embedder).toBe(BUILTIN_EMBEDDER_TAG);
    expect(JSON.parse(byId["k-null"].embedding)).toEqual(builtinEmbed("\n"));

    // The already-builtin row is untouched — same marker vector, same dims.
    expect(byId["k-builtin"].embedder).toBe(BUILTIN_EMBEDDER_TAG);
    expect(byId["k-builtin"].embedding).toBe("[5,5,5]");
    expect(Number(byId["k-builtin"].dimensions)).toBe(3);
  });

  test("re-running migration 055 is a no-op (idempotent)", async () => {
    const before = await api.migrationContext.getAll(
      "SELECT id, embedding, embedder FROM ai_knowledge ORDER BY id",
    );
    await applyRange(55, 55);
    const after = await api.migrationContext.getAll(
      "SELECT id, embedding, embedder FROM ai_knowledge ORDER BY id",
    );
    expect(after).toEqual(before);
  });

  test("the unified KB is fully visible to a builtin-tag retrieval query", async () => {
    const rows = await api.migrationContext.getAll(
      "SELECT id FROM ai_knowledge WHERE embedder = ?",
      [BUILTIN_EMBEDDER_TAG],
    );
    expect(rows).toHaveLength(5); // every row, no stragglers
    const stale = await api.migrationContext.getAll(
      "SELECT id FROM ai_knowledge WHERE embedder IS NULL OR embedder <> ?",
      [BUILTIN_EMBEDDER_TAG],
    );
    expect(stale).toHaveLength(0);
  });
});
