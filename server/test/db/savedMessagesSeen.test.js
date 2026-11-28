import { describe, test, expect, afterAll } from "vitest";

// ─────────────────────────────────────────────────────────────────────────────
// Saved messages seen status persistence — real Postgres database.
//
// Guarantees under test (Postgres driver):
//   * markMessageRead marks a saved-chat message as read where sender is reader
//   * markMessagesRead marks every message of the saved chat as read
//   * getMessages exposes read_at / read_by_user_id
//   * listChatsForUser exposes last_message_read_at / last_message_read_by_user_id
// ─────────────────────────────────────────────────────────────────────────────

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("savedMessagesSeen");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const {
  createUser,
  createChat,
  addChatMember,
  createMessage,
  markMessageRead,
  markMessagesRead,
  getMessages,
  listChatsForUser,
} = await import("../../db.js");

describe("Saved messages seen status persistence", () => {
  test("markMessageRead marks message as read in a saved chat where sender is reader", async () => {
    const userId = await createUser(
      "user_saved_" + Date.now(),
      "hash",
      "Saved User",
      null,
      "#10b981",
    );
    const chatId = await createChat("Saved messages", "saved", {
      createdByUserId: userId,
    });
    await addChatMember(chatId, userId, "owner");

    const messageId = await createMessage(chatId, userId, "My saved note");

    // Before markMessageRead, check message
    const msgsBefore = await getMessages(chatId);
    const msgBefore = msgsBefore.messages.find((m) => m.id === messageId);
    expect(msgBefore).toBeDefined();

    // Call markMessageRead as reader == sender
    await markMessageRead(messageId, userId);

    // Verify getMessages returns read_at and read_by_user_id
    const msgsAfter = await getMessages(chatId);
    const msgAfter = msgsAfter.messages.find((m) => m.id === messageId);
    expect(msgAfter).toBeDefined();
    expect(msgAfter.read_at).toBeTruthy();
    expect(msgAfter.read_by_user_id).toBe(userId);

    // Verify listChatsForUser returns last_message_read_at
    const chats = await listChatsForUser(userId);
    const savedChat = chats.find((c) => c.id === chatId);
    expect(savedChat).toBeDefined();
    expect(savedChat.last_message_read_at).toBeTruthy();
    expect(savedChat.last_message_read_by_user_id).toBe(userId);
  });

  test("markMessagesRead marks all messages as read in saved chat", async () => {
    const userId = await createUser(
      "user_saved_all_" + Date.now(),
      "hash",
      "Saved User All",
      null,
      "#10b981",
    );
    const chatId = await createChat("Saved messages", "saved", {
      createdByUserId: userId,
    });
    await addChatMember(chatId, userId, "owner");

    const msgId1 = await createMessage(chatId, userId, "Note 1");
    const msgId2 = await createMessage(chatId, userId, "Note 2");

    await markMessagesRead(chatId, userId);

    const msgs = await getMessages(chatId);
    const list = msgs.messages;
    const m1 = list.find((m) => m.id === msgId1);
    const m2 = list.find((m) => m.id === msgId2);

    expect(m1.read_at).toBeTruthy();
    expect(m2.read_at).toBeTruthy();
  });
});
