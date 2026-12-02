/**
 * Migration 054: re-embed the builtin knowledge base with the SEMANTIC
 * embedder (v2 of lib/localEmbedder.js).
 *
 * FIELD REPORT (2.0.0-dev.2): a knowledge entry «ساعت کاری: ۸ تا ۱۴» scored
 * 0.156 against the semantically identical question «چه ساعاتی هستید؟» —
 * the pure lexical embedder (word + character trigrams) cannot bridge
 * morphology and synonyms, so the strict gate answered "not in my
 * knowledge". The embedder v2 adds a Persian light stemmer and a curated
 * CONCEPT SPACE (≈12 support-domain semantic fields — working hours,
 * price, payment, shipping, warranty, refunds, contact, account, orders,
 * problems, discounts, tracking) on top of the hashing core: both the
 * question and the knowledge row land on the SAME concept dimensions, and
 * the field-report case now scores 0.391 — ABOVE the 0.35 lexical gate.
 *
 * THE VECTORS CHANGED MEANING, so every row the builtin embedder ever
 * produced must be recomputed — comparing a v1 vector against a v2 vector
 * is meaningless (same 512 dimensions, different space). The stored
 * question/answer/content text makes this a pure local re-embed: no
 * re-upload, no provider call, no data loss. Rows under provider tags are
 * untouched — their vectors still belong to their own endpoint/model.
 *
 * Idempotency: re-running recomputes the same vectors from the same text
 * (the embedder is deterministic); safe to re-run. Guarded on the table
 * and the embedder column (created by migration 052).
 */
import { builtinEmbed, BUILTIN_EMBEDDER_TAG, BUILTIN_EMBED_DIM } from "../lib/localEmbedder.js";

export const migration054AiKnowledgeSemanticReembed = {
  version: 54,
  up: async ({ db, getAll, tableExists, hasColumn }) => {
    if (!tableExists("ai_knowledge")) return;
    if (!hasColumn("ai_knowledge", "embedder")) return; // 052 not applied yet
    if (!hasColumn("ai_knowledge", "dimensions")) return;

    // Only rows the BUILTIN embedder produced (tag 'builtin'). Bare-NULL and
    // 'provider*' rows belong to other spaces and are left alone.
    const rows = (await getAll(
      "SELECT id, kind, question, answer, title, content FROM ai_knowledge WHERE embedder = ?",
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
        "UPDATE ai_knowledge SET embedding = ?, dimensions = ? WHERE id = ?",
        [JSON.stringify(vector), BUILTIN_EMBED_DIM, row.id],
      );
    }
  },
};
