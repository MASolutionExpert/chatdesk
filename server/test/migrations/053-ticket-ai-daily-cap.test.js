import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 053: the atomic DAILY AI answer counter on the ticket row
// (real PG).
//
//   * `tickets.ai_day_date` (nullable TEXT) + `tickets.ai_day_count`
//     (NOT NULL DEFAULT 0) exist after the migration;
//   * the exact conditional write shape db.js `reserveDailyAiSlot` uses
//     works — check-and-increment in ONE statement, rolling over when the
//     calendar day changes;
//   * the cap is enforced by the WHERE clause: a full day refuses the
//     update (rowCount 0), a fresh day resets the counter to 1;
//   * re-running the migration is a no-op (idempotency law);
//   * existing ticket rows read back as ai_day_date=NULL / count=0.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations053");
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

describe("migration 053 — tickets.ai_day_date / ai_day_count", () => {
  test("adds both columns; existing rows read back as NULL / 0", async () => {
    api = await openDatabase({ skipMigrations: true });
    await applyRange(1, 52);

    // Pre-053 ticket shape: a support ticket with an AI session, no daily
    // counter yet.
    await api.migrationContext.db.run(`
      INSERT INTO tickets (id, chat_id, department_id, customer_id, operator_id, status, ai_active, ai_replies, created_at)
      VALUES ('t-fix-1', '11111111-1111-4111-8111-111111111111', 1, 'customer-x', 'operator-x', 'open', 1, 2, CURRENT_TIMESTAMP::text)
    `);

    await applyRange(53, 53);

    const cols = await api.migrationContext.getAll(
      "SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name IN ('ai_day_date', 'ai_day_count') ORDER BY column_name",
    );
    expect(cols).toHaveLength(2);
    expect(cols[0].column_name).toBe("ai_day_count");
    expect(cols[0].is_nullable).toBe("NO");
    expect(cols[1].column_name).toBe("ai_day_date");
    expect(cols[1].is_nullable).toBe("YES");

    const rows = await api.migrationContext.getAll(
      "SELECT ai_day_date, ai_day_count FROM tickets WHERE chat_id = '11111111-1111-4111-8111-111111111111'",
    );
    expect(rows[0].ai_day_date).toBeNull();
    expect(Number(rows[0].ai_day_count)).toBe(0);
  });

  test("reserveDailyAiSlot's exact write shape: reserves, rolls over, refuses a full day", async () => {
    const run = (sql, params) => api.migrationContext.db.run(sql, params);
    const chatId = "11111111-1111-4111-8111-111111111111";
    const reserve = (day, cap) =>
      run(
        `UPDATE tickets SET
           ai_day_count = CASE WHEN ai_day_date = ? THEN ai_day_count + 1 ELSE 1 END,
           ai_day_date = ?
         WHERE chat_id = ? AND ai_active = 1 AND status <> 'closed'
           AND (? = 0 OR CASE WHEN ai_day_date = ? THEN ai_day_count ELSE 0 END < ?)`,
        [day, day, chatId, cap, day, cap],
      );

    // Fresh day: the first reserve rolls the counter to 1 (not 0+1).
    expect(await reserve("2026-12-01", 2)).toBe(1);
    let rows = await api.migrationContext.getAll(
      `SELECT ai_day_date, ai_day_count FROM tickets WHERE chat_id = '${chatId}'`,
    );
    expect(rows[0].ai_day_date).toBe("2026-12-01");
    expect(Number(rows[0].ai_day_count)).toBe(1);

    // Same day, still below the cap.
    expect(await reserve("2026-12-01", 2)).toBe(1);
    // Cap reached: the WHERE clause refuses the update.
    expect(await reserve("2026-12-01", 2)).toBe(0);

    // A NEW calendar day resets the counter to 1 even without a manual reset
    // (this is what makes close/reopen farming impossible — the counter
    // survives the reopen but rolls with the day).
    expect(await reserve("2026-12-02", 2)).toBe(1);
    rows = await api.migrationContext.getAll(
      `SELECT ai_day_date, ai_day_count FROM tickets WHERE chat_id = '${chatId}'`,
    );
    expect(rows[0].ai_day_date).toBe("2026-12-02");
    expect(Number(rows[0].ai_day_count)).toBe(1);

    // cap = 0 means unlimited.
    expect(await reserve("2026-12-02", 0)).toBe(1);

    // A deactivated (or closed) ticket never reserves.
    await run(`UPDATE tickets SET ai_active = 0 WHERE chat_id = '${chatId}'`);
    expect(await reserve("2026-12-02", 0)).toBe(0);
  });

  test("re-running migration 053 is a no-op (idempotency)", async () => {
    await applyRange(53, 53);
    const cols = await api.migrationContext.getAll(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tickets' AND column_name IN ('ai_day_date', 'ai_day_count') ORDER BY column_name",
    );
    expect(cols).toHaveLength(2);
  });
});
