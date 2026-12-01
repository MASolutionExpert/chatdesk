/**
 * Migration 052: tag every knowledge row with the embedder that produced it.
 *
 * The RAG layer now ships a BUILT-IN local embedder (lib/localEmbedder.js —
 * a hashing-trick bag-of-n-grams vectorizer, zero dependencies, zero
 * provider calls), so the owner no longer needs an external embeddings
 * endpoint at all. `ticket_ai_config` gains an `embeddingMethod`
 * ("builtin" | "provider"), and retrieval must never mix vectors from two
 * different embedders — a 512-dim local vector compared against a
 * 1536-dim OpenAI vector would produce meaningless cosine scores.
 *
 * `ai_knowledge.embedder` carries that identity per row:
 *   - 'builtin'            → produced by the local embedder;
 *   - 'provider:<model>'   → produced by the BYOK embeddings endpoint
 *                            (rows created before this migration carried
 *                            provider vectors, so the backfill below tags
 *                            them 'provider' — the exact model is unknown,
 *                            and any provider-model switch re-embeds via
 *                            the admin panel's rebuild action anyway).
 *
 * The admin panel shows a "stale rows" warning when knowledge exists that
 * the current embedder cannot read, with a one-click rebuild that re-embeds
 * everything from the stored question/answer/content text — no re-upload
 * needed.
 *
 * Idempotency: guarded ALTER + conditional backfill; safe to re-run.
 */
export const migration052AiKnowledgeEmbedder = {
  version: 52,
  // NOTE: `up` MUST be async and MUST await every db.run call, exactly like
  // migration 050 — see the note in 051.
  up: async ({ db, tableExists, hasColumn }) => {
    if (!tableExists("ai_knowledge")) return;
    if (!hasColumn("ai_knowledge", "embedder")) {
      await db.run("ALTER TABLE ai_knowledge ADD COLUMN embedder TEXT");
      await db.run(
        "UPDATE ai_knowledge SET embedder = 'provider' WHERE embedder IS NULL",
      );
    }
  },
};
