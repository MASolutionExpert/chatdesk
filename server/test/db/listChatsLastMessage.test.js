import { describe, expect, test, afterAll } from "vitest";
import crypto from "node:crypto";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// listChatsForUser last_message ordering and update regression (Postgres).
//
// The last-message subquery orders by created_at DESC, id DESC — the
// timestamp must WIN over the (random) UUID id order, and the preview must
// track edits and delete-for-everyone. The messages are inserted raw with
// fixed UUIDs (lexicographically larger id + EARLIER timestamp vs smaller id
// + LATER timestamp) and pre-encrypted bodies so the raw inserts match what
// createMessage would have stored.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("listChatsLastMessage");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});
process.env.STORAGE_ENCRYPTION_KEY = "listchats-lastmsg-test-key";

const { createUser, createChat, addChatMember, run, listChatsForUser } =
  await import("../../db.js");
const { storageEncryption } = await import("../../lib/storageEncryption.js");

async function seedGroupChat() {
  const userId = await createUser(`lcm-alice-${Date.now()}`, "hash", "Alice");
  const chatId = await createChat("Test Group", "group");
  await addChatMember(chatId, userId, "owner");
  return { userId, chatId };
}

describe("listChatsForUser last_message ordering and update regression", () => {
  test("selects latest message chronologically even when newer message has lexicographically smaller UUID", async () => {
    const { userId, chatId } = await seedGroupChat();

    // Message 1: earlier timestamp, lexicographically LARGER UUID
    const msg1Id = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const msg1Body = storageEncryption.encryptText("First message");
    await run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)",
      [msg1Id, chatId, userId, msg1Body, "2026-08-11 10:00:00"],
    );

    // Message 2: later timestamp, lexicographically SMALLER UUID
    const msg2Id = "00000000-0000-4000-8000-000000000000";
    const msg2Body = storageEncryption.encryptText("Second message");
    await run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)",
      [msg2Id, chatId, userId, msg2Body, "2026-08-11 10:05:00"],
    );

    const chats = await listChatsForUser(userId);
    expect(chats.length).toBe(1);
    expect(chats[0].last_message_id).toBe(msg2Id);
    expect(chats[0].last_message).toBe("Second message");
  });

  test("updates last_message preview when latest message is edited", async () => {
    const { userId, chatId } = await seedGroupChat();

    const msgId = crypto.randomUUID();
    const initialBody = storageEncryption.encryptText("Original text");
    await run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)",
      [msgId, chatId, userId, initialBody, "2026-08-11 10:00:00"],
    );

    // Edit message
    const editedBody = storageEncryption.encryptText("Edited text");
    await run("UPDATE chat_messages SET edited_body = ? WHERE id = ?", [
      editedBody,
      msgId,
    ]);

    const chats = await listChatsForUser(userId);
    expect(chats.length).toBe(1);
    expect(chats[0].last_message_id).toBe(msgId);
    expect(chats[0].last_message).toBe("Edited text");
  });

  test("updates last_message preview when latest message is deleted", async () => {
    const { userId, chatId } = await seedGroupChat();

    const msg1Id = crypto.randomUUID();
    const msg1Body = storageEncryption.encryptText("First message");
    await run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)",
      [msg1Id, chatId, userId, msg1Body, "2026-08-11 10:00:00"],
    );

    const msg2Id = crypto.randomUUID();
    const msg2Body = storageEncryption.encryptText("Second message");
    await run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, created_at) VALUES (?, ?, ?, ?, ?)",
      [msg2Id, chatId, userId, msg2Body, "2026-08-11 10:05:00"],
    );

    // Delete message 2 for everyone
    await run(
      "UPDATE chat_messages SET hidden_everyone_at = ? WHERE id = ?",
      ["2026-08-11 10:06:00", msg2Id],
    );

    const chats = await listChatsForUser(userId);
    expect(chats.length).toBe(1);
    expect(chats[0].last_message_id).toBe(msg1Id);
    expect(chats[0].last_message).toBe("First message");
  });
});
