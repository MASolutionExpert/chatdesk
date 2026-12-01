/**
 * Migration 053: atomic per-ticket DAILY AI answer counter.
 *
 * The previous daily cap counted every assistant-posted chat_message of the
 * current UTC day straight from the message store (field-review findings):
 *   - it counted the token-free welcome message, the knowledge-miss
 *     templates, the hand-off notes and the notices themselves — so the cap
 *     was reached long before the owner's intent;
 *   - the day boundary was UTC, which for UTC+03:30 deployments resets at
 *     03:30 local time;
 *   - the read-then-act check raced parallel customer messages exactly like
 *     the per-session quota did.
 *
 * Two columns on the ticket row fix all three:
 *   - `tickets.ai_day_date`  — the calendar day the counter belongs to.
 *   - `tickets.ai_day_count` — real LLM answers served that day (the
 *     welcome message and the token-free templates never touch it).
 *
 * The service reserves a daily slot with a single conditional UPDATE
 * (db.js `reserveDailyAiSlot`) BEFORE the LLM call: the check and the
 * increment are one atomic statement, and the counter rolls over to 1 the
 * first time a message is served on a new day. Because the counter lives on
 * the ticket row and only rolls with the calendar, closing and reopening
 * the ticket cannot farm fresh AI answers.
 *
 * The time zone used for "today" is the owner's `dailyLimitTimezone`
 * setting (IANA name; empty = the server's local time zone) — so the cap
 * resets at local midnight, matching what the notice text promises.
 *
 * Additive columns with defaults: every existing INSERT keeps working and
 * existing rows read back as ai_day_date=NULL / ai_day_count=0.
 *
 * Idempotency: guarded ALTERs; safe to re-run.
 */
export const migration053TicketAiDailyCap = {
  version: 53,
  // NOTE: `up` MUST be async and MUST await every db.run call, exactly like
  // migration 050 — see the note in 051.
  up: async ({ db, tableExists, hasColumn }) => {
    if (!tableExists("tickets")) return;
    if (!hasColumn("tickets", "ai_day_date")) {
      await db.run("ALTER TABLE tickets ADD COLUMN ai_day_date TEXT");
    }
    if (!hasColumn("tickets", "ai_day_count")) {
      await db.run("ALTER TABLE tickets ADD COLUMN ai_day_count INTEGER NOT NULL DEFAULT 0");
    }
  },
};
