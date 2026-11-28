import { describe, test, expect, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// afterCreatedAt string comparison regression (Postgres driver).
//
// The client passes ISO format with 'T' (e.g. "2026-08-13T01:25:00.000Z" or
// new Date(msg1.created_at).toISOString()) as afterCreatedAt. The stored
// created_at may carry the space-separated "YYYY-MM-DD HH:MM:SS" format, so
// the afterId + afterCreatedAt filter must still return every message newer
// than that instant — a plain string compare would mis-order the two formats.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("afterCreatedAt");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const { getMessages, createMessage, createChat, createUser } = await import(
  "../../db.js"
);

describe("afterCreatedAt ISO-'T' comparison regression", () => {
  test("getMessages with afterId and ISO afterCreatedAt ('T') returns newer messages", async () => {
    const userId = await createUser(
      "user_ts_" + Date.now(),
      "hash",
      "Nick",
      null,
      "#10b981",
    );
    const chatId = await createChat("TS Test Chat", "dm");

    // Create first message
    const msg1Id = await createMessage(chatId, userId, "First message");

    // Small delay to ensure timestamp separation
    await new Promise((r) => setTimeout(r, 1100));

    // Create second message
    const msg2Id = await createMessage(chatId, userId, "Second message");

    // Fetch messages to get msg1's created_at
    const resAll = await getMessages(chatId);
    const msgs = resAll.messages;
    expect(msgs.length).toBe(2);

    const msg1 = msgs.find((m) => m.id === msg1Id);
    const msg2 = msgs.find((m) => m.id === msg2Id);
    expect(msg1).toBeDefined();
    expect(msg2).toBeDefined();

    // Client passes ISO format with 'T' (e.g. "2026-08-13T01:25:00.000Z" or new Date(msg1.created_at).toISOString())
    const isoCreatedAt = new Date(msg1.created_at).toISOString();

    // Query messages after msg1 using ISO timestamp
    const resAfter = await getMessages(chatId, {
      afterId: msg1.id,
      afterCreatedAt: isoCreatedAt,
      tailDelta: true,
    });
    const afterMsgs = resAfter.messages;

    // msg2 MUST be returned!
    const foundMsg2 = afterMsgs.some((m) => m.id === msg2Id);
    expect(foundMsg2).toBe(true);
  });
});
