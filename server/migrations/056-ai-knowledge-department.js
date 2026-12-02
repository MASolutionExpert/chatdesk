/**
 * Migration 056: department-scoped knowledge entries (review S7).
 *
 * Until now the ticket-AI knowledge base was ONE flat pool: every entry was
 * retrievable for every ticket, regardless of the ticket's department. On a
 * deployment with distinct departments (Billing, Technical, …) that has two
 * consequences the review flagged: a Billing entry can leak into a Technical
 * ticket's context (wrong answers that LOOK confident), and owners cannot
 * file department-specific answers at all.
 *
 * This migration adds a nullable `department_id` to ai_knowledge:
 *
 *   - NULL  → the entry is GLOBAL: retrievable for every ticket (existing
 *     rows stay exactly where they are — the default for everything ingested
 *     before this migration).
 *   - set   → the entry is retrievable ONLY for tickets of that department.
 *     The scope law is strict: a ticket of department X retrieves
 *     (global ∪ X); a ticket with NO department retrieves (global) only.
 *
 * The column is INTEGER to match departments.id (SERIAL) and
 * tickets.department_id / chats.department_id (INTEGER, migration 042/045).
 *
 * The retrieval side (lib/ticketAi.js rankByVector) applies the same law,
 * so the vector pool, the lexical ranking and the CRAG corrective loop all
 * see exactly the scoped set.
 *
 * Idempotency: guarded on hasColumn; safe to re-run.
 */
export const migration056AiKnowledgeDepartment = {
  version: 56,
  up: async ({ db, tableExists, hasColumn }) => {
    if (!tableExists("ai_knowledge")) return; // 050 not applied yet
    if (hasColumn("ai_knowledge", "department_id")) return;
    await db.run("ALTER TABLE ai_knowledge ADD COLUMN department_id INTEGER");
    await db.run(
      "CREATE INDEX IF NOT EXISTS idx_ai_knowledge_department ON ai_knowledge(department_id)",
    );
  },
};
