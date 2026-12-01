/**
 * Migration 050: AI knowledge base — the ticket-AI domain's own store.
 *
 * The ticket AI assistant (a minimal RAG layer, qragy-style) answers customer
 * questions inside AI-handled support tickets using an owner-provided
 * knowledge base. This table stores that knowledge in two shapes:
 *
 *   - kind 'qa'  : one question→answer pair (owner-entered or CSV/JSON
 *                  import). The question (plus the answer's first chunk) is
 *                  what gets embedded for retrieval; the answer is served
 *                  verbatim into the LLM context.
 *   - kind 'doc' : one text chunk carved out of an uploaded document
 *                  (.txt/.md/.csv/.json). `title` carries the source file
 *                  name, `chunk_index` the chunk's position inside it.
 *
 * `embedding` holds the vector returned by the BYOK embedding endpoint as a
 * JSON array of floats (TEXT column — Postgres has no portable vector type
 * without extensions, and the KB is small enough that in-JS cosine ranking
 * over one SELECT is the whole point of staying minimal/low-resource).
 * `dimensions` records the vector length so a provider/model switch (which
 * changes dimensionality) can be detected and the owner prompted to
 * re-ingest.
 *
 * Configuration (BYOK keys, models, toggles, welcome message) lives in the
 * existing app_settings KV store under the `ticket_ai_config` key — same
 * pattern as branding — so this migration only carries the knowledge rows.
 *
 * Idempotency: CREATE TABLE IF NOT EXISTS; safe to re-run.
 */
export const migration050AiKnowledge = {
  version: 50,
  // NOTE: `up` MUST be async and MUST await every db.run call. In Postgres
  // mode the migration context queues queries onto a promise chain; only the
  // runner (`await migration.up(...)`) guarantees ordering.
  up: async ({ db }) => {
    await db.run(`
      CREATE TABLE IF NOT EXISTS ai_knowledge (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        question TEXT,
        answer TEXT,
        title TEXT,
        content TEXT,
        chunk_index INTEGER,
        embedding TEXT,
        dimensions INTEGER,
        created_at TEXT NOT NULL DEFAULT (CURRENT_TIMESTAMP::text)
      )
    `);
    await db.run(
      "CREATE INDEX IF NOT EXISTS idx_ai_knowledge_kind ON ai_knowledge(kind)",
    );
    await db.run(
      "CREATE INDEX IF NOT EXISTS idx_ai_knowledge_title ON ai_knowledge(title)",
    );
  },
};
