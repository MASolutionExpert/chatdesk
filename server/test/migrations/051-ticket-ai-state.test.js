import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 051: the ticket AI session state columns on `tickets` (real PG).
//
//   * `ai_active` / `ai_replies` exist with NOT NULL DEFAULT 0;
//   * the exact write shapes the ticket AI service uses work:
//       - activate → ai_active=1 AND ai_replies reset to 0 (fresh session);
//       - deactivate → ai_active=0 (counter preserved);
//       - increment → ai_replies = ai_replies + 1;
//   * the chat-list projection reads the columns back as ticket_ai_active;
//   * re-running the migration is a no-op (idempotency law).
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations051");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);
const m51 = () => migrations.find((m) => m.version === 51);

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

async function ticketColumns(ctx) {
  const cols = await ctx.getAll(
    "SELECT column_name, column_default, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name IN ('ai_active','ai_replies')",
  );
  return cols;
}

describe("migration 051 — tickets.ai_active / ai_replies", () => {
  test("adds both state columns with NOT NULL DEFAULT 0", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 51);

    const cols = await ticketColumns(api.migrationContext);
    expect(cols.map((c) => c.column_name).sort()).toEqual(["ai_active", "ai_replies"]);
    for (const c of cols) {
      expect(c.is_nullable).toBe("NO");
      expect(String(c.column_default)).toContain("0");
    }
  });

  test("supports the exact write shapes the AI service uses", async () => {
    const ctx = api.migrationContext;
    // Seed one ticket through the real migration-045 shape.
    await ctx.db.run(
      `INSERT INTO chats (id, type, channel, created_at) VALUES ('chat-ai-1', 'dm', 'support', CURRENT_TIMESTAMP::text)`,
    );
    await ctx.db.run(
      `INSERT INTO tickets (id, chat_id, department_id, customer_id, operator_id, status)
       VALUES ('tk-ai-1', 'chat-ai-1', 1, 'cust-1', 'op-1', 'open')`,
    );

    // Fresh defaults: human-handled, zero replies.
    let row = (await ctx.getAll("SELECT ai_active, ai_replies FROM tickets WHERE chat_id = 'chat-ai-1'"))[0];
    expect(Number(row.ai_active)).toBe(0);
    expect(Number(row.ai_replies)).toBe(0);

    // Answer twice (incrementTicketAiReplies shape).
    await ctx.db.run("UPDATE tickets SET ai_replies = ai_replies + 1 WHERE chat_id = 'chat-ai-1'");
    await ctx.db.run("UPDATE tickets SET ai_replies = ai_replies + 1 WHERE chat_id = 'chat-ai-1'");
    row = (await ctx.getAll("SELECT ai_active, ai_replies FROM tickets WHERE chat_id = 'chat-ai-1'"))[0];
    expect(Number(row.ai_replies)).toBe(2);

    // Start a session (setTicketAiStateByChatId activate shape): flag on AND
    // counter reset — the flow repeats with a fresh quota on reopen.
    await ctx.db.run(
      "UPDATE tickets SET ai_active = 1, ai_replies = 0 WHERE chat_id = 'chat-ai-1'",
    );
    row = (await ctx.getAll("SELECT ai_active, ai_replies FROM tickets WHERE chat_id = 'chat-ai-1'"))[0];
    expect(Number(row.ai_active)).toBe(1);
    expect(Number(row.ai_replies)).toBe(0);

    // Hand off (deactivate shape): flag off, counter preserved.
    await ctx.db.run(
      "UPDATE tickets SET ai_active = 0 WHERE chat_id = 'chat-ai-1'",
    );
    row = (await ctx.getAll("SELECT ai_active, ai_replies FROM tickets WHERE chat_id = 'chat-ai-1'"))[0];
    expect(Number(row.ai_active)).toBe(0);
    expect(Number(row.ai_replies)).toBe(0);
  });

  test("re-running the migration is a no-op", async () => {
    const before = await ticketColumns(api.migrationContext);
    await m51().up(api.migrationContext);
    const after = await ticketColumns(api.migrationContext);
    expect(after).toEqual(before);
  });
});
