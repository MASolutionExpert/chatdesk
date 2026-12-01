/**
 * Migration 051: Ticket AI session state on the ticket row.
 *
 * The ticket AI layer's revised workflow keeps the fair operator routing
 * COMPLETELY untouched: a support ticket is still assigned to a human
 * operator at creation time (`pickOperatorForDepartment`), and that operator
 * is a chat member from the first message — present, watching, and free to
 * take over at any moment. What changed is WHO ANSWERS while the session is
 * active, and that "who" needs its own per-ticket state:
 *
 * - `tickets.ai_active`: 1 while the AI assistant is the responder of the
 *   current ticket session (greeting + RAG answers), 0 once a human took
 *   over. The session ends — and the flag flips to 0 — when the operator
 *   replies, the customer requests human support, the assistant cannot
 *   answer from the knowledge base, or the ticket is referred/closed.
 * - `tickets.ai_replies`: how many AI answers the CURRENT session has
 *   consumed (the `maxAiMessages` quota). Reset to 0 every time a session
 *   starts, so a closed-and-reopened ticket repeats the AI flow with a
 *   fresh quota — and the welcome message never counts against it, because
 *   the welcome is a plain project message posted without any LLM call.
 *
 * The ticket's `operator_id` keeps pointing at the HUMAN operator at all
 * times — fair routing counts this ticket against their workload exactly
 * like every non-AI ticket (migration 045 semantics, unchanged).
 *
 * Additive columns with defaults: every existing INSERT keeps working and
 * existing rows read back as ai_active=0 (human-handled), ai_replies=0.
 *
 * Idempotency: guarded ALTERs; safe to re-run.
 */
export const migration051TicketAiState = {
  version: 51,
  // NOTE: `up` MUST be async and MUST await every db.run call, exactly like
  // migration 050: the runner only guarantees statement ordering through the
  // awaited promise chain. A silently failed (or un-awaited) ALTER here is
  // NOT cosmetic — `listChatsForUser` selects t.ai_active unconditionally,
  // so a missing column would 500 every user's chat list.
  up: async ({ db, tableExists, hasColumn }) => {
    if (!tableExists("tickets")) return;
    if (!hasColumn("tickets", "ai_active")) {
      await db.run("ALTER TABLE tickets ADD COLUMN ai_active INTEGER NOT NULL DEFAULT 0");
    }
    if (!hasColumn("tickets", "ai_replies")) {
      await db.run("ALTER TABLE tickets ADD COLUMN ai_replies INTEGER NOT NULL DEFAULT 0");
    }
  },
};
