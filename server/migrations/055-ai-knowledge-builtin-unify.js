/**
 * Migration 055: unify the whole knowledge base under the BUILTIN embedder.
 *
 * 2.0.0-dev.9 removed the provider-embeddings path (and its admin selector):
 * the CRAG judge reads every retrieval candidate BY MEANING, so a second
 * embedding space bought nothing but complexity — one embedder means one
 * vector space that can never be mixed, mismatched or go stale by a model
 * switch. `embedderTag()` is now a constant (`builtin`).
 *
 * THAT MEANS every row still tagged `provider:*` / bare `provider` / NULL
 * (pre-052 rows) would be invisible to retrieval forever. The stored
 * question/answer/content text makes the cure a pure LOCAL re-embed: no
 * re-upload, no provider call, no data loss. Rows already tagged `builtin`
 * are left untouched.
 *
 * Idempotency: re-running recomputes the same vectors from the same text
 * (the embedder is deterministic); safe to re-run. Guarded on the table
 * and the embedder column (created by migration 052).
 */
import { builtinEmbed, BUILTIN_EMBEDDER_TAG, BUILTIN_EMBED_DIM } from "../lib/localEmbedder.js";

export const migration055AiKnowledgeBuiltinUnify = {
  version: 55,
  up: async ({ db, getAll, tableExists, hasColumn }) => {
    if (!tableExists("ai_knowledge")) return;
    if (!hasColumn("ai_knowledge", "embedder")) return; // 052 not applied yet
    if (!hasColumn("ai_knowledge", "dimensions")) return;

    // Every row that is NOT already in the builtin space. The single-tenant
    // KB is owner-curated (≤ 5,000 rows); a simple per-row UPDATE loop
    // keeps the migration dependency-free and readable.
    const rows = (await getAll(
      "SELECT id, kind, question, answer, title, content FROM ai_knowledge WHERE embedder IS NULL OR embedder <> ?",
      [BUILTIN_EMBEDDER_TAG],
    )) || [];
    if (!rows.length) return;

    for (const row of rows) {
      const text =
        row.kind === "qa"
          ? `${row.question || ""}\n${String(row.answer || "").slice(0, 400)}`
          : `${row.title || ""}\n${row.content || ""}`;
      const vector = builtinEmbed(text);
      await db.run(
        "UPDATE ai_knowledge SET embedding = ?, dimensions = ?, embedder = ? WHERE id = ?",
        [JSON.stringify(vector), BUILTIN_EMBED_DIM, BUILTIN_EMBEDDER_TAG, row.id],
      );
    }
  },
};
