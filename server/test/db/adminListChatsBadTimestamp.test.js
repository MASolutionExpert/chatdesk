import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// adminListChats — a single chat_messages row with a created_at that is not a
// timestamp at all (e.g. the empty string left behind by a legacy/failed
// migration run) must not 500 the whole admin chats list (review NR2).
//
// Before the fix the SELECT carried a bare `MAX(created_at::timestamptz)`, so
// one bad row made EVERY list/sort call fail with:
//   invalid input syntax for type timestamp with time zone: ""
// The cast is now CASE-guarded on the `^\d{4}-\d{2}-\d{2}` shape: bad rows
// contribute no activity (NULL) instead of poisoning the aggregate.
// ─────────────────────────────────────────────────────────────────────────────

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("adminListChatsBadTs");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-badts-"));

const {
  adminListChats,
  createChat,
  createUser,
  addChatMember,
  createMessage,
  run,
} = await import("../../db.js");

const STAMP = Date.now();

async function setMessageCreatedAt(messageId, value) {
  await run("UPDATE chat_messages SET created_at = ? WHERE id = ?", [
    value,
    messageId,
  ]);
}

describe("adminListChats survives a non-timestamp chat_messages.created_at", () => {
  test("a chat whose only message has created_at='' is listed with NULL last activity", async () => {
    const user = {
      id: await createUser(`adm_badts_u_${STAMP}`, "password123"),
    };

    const brokenChat = await createChat(`Bad Stamp Chat ${STAMP}`, "group", {});
    const badMessage = await createMessage(brokenChat, user.id, "legacy row");
    await setMessageCreatedAt(badMessage, "");

    // This exact call used to throw
    // "invalid input syntax for type timestamp with time zone: ''".
    const res = await adminListChats({ sortBy: "id", limit: 500 });
    const chats = res.chats || [];
    const row = chats.find((c) => String(c.id) === String(brokenChat));

    expect(row).toBeTruthy();
    expect(row.last_message_at ?? null).toBeNull();
    // The chat's message is still counted — only the activity stamp is lost.
    expect(Number(row.message_count)).toBeGreaterThanOrEqual(1);
  });

  test("the CASE guard keeps real activity for chats with valid timestamps (both stored formats)", async () => {
    const user = {
      id: await createUser(`adm_badts_v_${STAMP}`, "password123"),
    };

    const spaceChat = await createChat(`Good Space ${STAMP}`, "group", {});
    const mSpace = await createMessage(spaceChat, user.id, "space format");
    await setMessageCreatedAt(mSpace, "2025-02-01 10:00:00");

    const isoChat = await createChat(`Good ISO ${STAMP}`, "group", {});
    const mIso = await createMessage(isoChat, user.id, "iso format");
    await setMessageCreatedAt(mIso, "2025-02-02T10:00:00.000Z");

    // Mixed with a bad row too — the good rows must still aggregate.
    const badMessage = await createMessage(isoChat, user.id, "poison");
    await setMessageCreatedAt(badMessage, "");

    const res = await adminListChats({
      sortBy: "last_message_at",
      sortDir: "DESC",
      limit: 500,
    });
    const byId = new Map(
      (res.chats || []).map((c) => [String(c.id), c]),
    );

    const spaceRow = byId.get(String(spaceChat));
    const isoRow = byId.get(String(isoChat));
    // timestamptz comes back as a Date (or ISO string) — compare instants.
    expect(new Date(spaceRow.last_message_at).toISOString()).toMatch(
      /^2025-02-01T10:00:00/,
    );
    expect(new Date(isoRow.last_message_at).toISOString()).toMatch(
      /^2025-02-02T10:00:00/,
    );
    // newest activity first, and both good chats sort above any NULL row
    const ids = (res.chats || []).map((c) => String(c.id));
    expect(ids.indexOf(String(isoChat))).toBeLessThan(
      ids.indexOf(String(spaceChat)),
    );
  });
});
