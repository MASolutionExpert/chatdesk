import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ─────────────────────────────────────────────────────────────────────────────
// Real-Postgres integration for the admin chats list filters (1.4.0-dev.9):
//
//  1. type=support — the "Support messages" type filter — returns ONLY the
//     DM chats riding the support channel (the ticket threads), never plain
//     DMs, groups or channels.
//  2. createdFrom / createdTo — the created-at time window — behaves like the
//     helpdesk report's range: UTC day bounds, inclusive from, to-day
//     inclusive via an exclusive next-day bound, and correct across BOTH
//     stored timestamp formats (the space-separated "YYYY-MM-DD HH:MM:SS"
//     default format and ISO "YYYY-MM-DDTHH:MM:SSZ") since the created_at
//     column is TEXT on both dialects and carries mixed formats.
// ─────────────────────────────────────────────────────────────────────────────

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("adminChatsFilters");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-adminchats-"));

const {
  adminListChats,
  createChat,
  createUser,
  addChatMember,
  createMessage,
  run,
  getRow,
} = await import("../../db.js");

const STAMP = Date.now();

async function setMessageCreatedAt(messageId, value) {
  await run("UPDATE chat_messages SET created_at = ? WHERE id = ?", [value, messageId]);
}

async function setCreatedAt(chatId, value) {
  await run("UPDATE chats SET created_at = ? WHERE id = ?", [value, chatId]);
}

describe("adminListChats — type=support filter", () => {
  test("returns only support-channel DM chats (tickets)", async () => {
    const user = { id: await createUser(`adm_chats_filter_u_${STAMP}`, "password123") };

    const supportChatId = await createChat("dm", "dm", { channel: "support" });
    await addChatMember(supportChatId, user.id, "member");

    const directChatId = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(directChatId, user.id, "member");

    const groupId = await createChat(`Plain Group ${STAMP}`, "group", {});

    const res = await adminListChats({ typeFilter: "support", limit: 500 });
    const chats = res.chats || [];
    const ids = chats.map((c) => String(c.id));

    expect(ids).toContain(String(supportChatId));
    expect(ids).not.toContain(String(directChatId));
    expect(ids).not.toContain(String(groupId));
    for (const chat of chats) {
      expect(chat.type).toBe("dm");
      expect(chat.channel).toBe("support");
    }
  });

  test("type=dm still returns both direct and support DMs", async () => {
    const res = await adminListChats({ typeFilter: "dm", limit: 500 });
    const channels = new Set((res.chats || []).map((c) => c.channel));
    expect(channels.has("support")).toBe(true);
    expect(channels.has("direct")).toBe(true);
  });

  test("every chat row carries an explicit isTicket classification", async () => {
    // Regression (1.5.0-dev.3): the admin panel showed ticket threads as
    // "Direct message" with a second "Ticket" badge, because the stored
    // type stays "dm" and only the channel distinguished tickets. The list
    // must now classify explicitly: support-channel DMs → isTicket: true,
    // messenger DMs / groups / channels → isTicket: false.
    const user = { id: await createUser(`adm_chats_isticket_u_${STAMP}`, "password123") };

    const supportChatId = await createChat("dm", "dm", { channel: "support" });
    await addChatMember(supportChatId, user.id, "member");
    const directChatId = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(directChatId, user.id, "member");
    const groupId = await createChat(`Plain Group ${STAMP}b`, "group", {});

    const res = await adminListChats({ limit: 500 });
    const chats = res.chats || [];
    const byId = (id) => chats.find((c) => String(c.id) === String(id));

    const ticket = byId(supportChatId);
    expect(ticket.isTicket).toBe(true);
    expect(ticket.type).toBe("dm"); // stored type unchanged
    expect(ticket.channel).toBe("support");

    expect(byId(directChatId).isTicket).toBe(false);
    expect(byId(groupId).isTicket).toBe(false);
  });
});

describe("adminListChats — createdFrom / createdTo window", () => {
  // Distinct day anchors so other rows in the shared test database cannot
  // leak into these windows.
  const DAY_A = "2020-03-15"; // space-separated format row
  const DAY_B = "2021-07-02"; // ISO format row

  let spaceFormatRowId;
  let isoRowId;

  const fetchWindow = async ({ from, to }) => {
    const res = await adminListChats({ createdFrom: from, createdTo: to, limit: 500 });
    return (res.chats || []).map((c) => String(c.id));
  };

  test("inclusive from + inclusive to across BOTH timestamp formats", async () => {
    spaceFormatRowId = await createChat(`Window SpaceFormat ${STAMP}`, "group", {});
    await setCreatedAt(spaceFormatRowId, `${DAY_A} 10:30:00`);

    isoRowId = await createChat(`Window ISO ${STAMP}`, "group", {});
    await setCreatedAt(isoRowId, `${DAY_B}T23:59:59.000Z`);

    // Each day window contains exactly its own row — proves the ISO
    // late-night row is NOT lost to the exclusive next-day bound and the
    // space-separated-format row matches the same predicate.
    const dayA = await fetchWindow({ from: DAY_A, to: DAY_A });
    expect(dayA).toContain(String(spaceFormatRowId));
    expect(dayA).not.toContain(String(isoRowId));

    const dayB = await fetchWindow({ from: DAY_B, to: DAY_B });
    expect(dayB).toContain(String(isoRowId));
    expect(dayB).not.toContain(String(spaceFormatRowId));
  });

  test("spanning window contains both; out-of-range windows contain neither", async () => {
    const both = await fetchWindow({ from: DAY_A, to: DAY_B });
    expect(both).toContain(String(spaceFormatRowId));
    expect(both).toContain(String(isoRowId));

    const before = await fetchWindow({ from: "2019-01-01", to: "2019-12-31" });
    expect(before).not.toContain(String(spaceFormatRowId));
    expect(before).not.toContain(String(isoRowId));

    const after = await fetchWindow({ from: "2022-01-01", to: "2022-12-31" });
    expect(after).not.toContain(String(spaceFormatRowId));
    expect(after).not.toContain(String(isoRowId));
  });

  test("no range = no filtering (all chats)", async () => {
    const res = await adminListChats({ limit: 500 });
    const ids = (res.chats || []).map((c) => String(c.id));
    expect(ids).toContain(String(spaceFormatRowId));
    expect(ids).toContain(String(isoRowId));
  });

  test("combined type=support + date window intersects", async () => {
    const user = { id: await createUser(`adm_chats_filter_u2_${STAMP}`, "password123") };
    const supportInRange = await createChat("dm", "dm", { channel: "support" });
    await addChatMember(supportInRange, user.id, "member");
    await setCreatedAt(supportInRange, `${DAY_A} 09:00:00`);

    const supportOutRange = await createChat("dm", "dm", { channel: "support" });
    await addChatMember(supportOutRange, user.id, "member");
    await setCreatedAt(supportOutRange, `${DAY_B}T12:00:00.000Z`);

    const res = await adminListChats({ typeFilter: "support", createdFrom: DAY_A, createdTo: DAY_A, limit: 500 });
    const ids = (res.chats || []).map((c) => String(c.id));
    expect(ids).toContain(String(supportInRange));
    expect(ids).not.toContain(String(supportOutRange));
  });

  test("persisted rows really carry the two mixed formats", async () => {
    const a = await getRow("SELECT created_at FROM chats WHERE id = ?", [spaceFormatRowId]);
    const b = await getRow("SELECT created_at FROM chats WHERE id = ?", [isoRowId]);
    expect(String(a.created_at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(String(b.created_at)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });
});

describe("adminListChats — last activity ordering", () => {
  test("sortBy=last_message_at DESC puts the newest activity first and sinks messageless chats last", async () => {
    const user = { id: await createUser(`adm_chats_activity_u_${STAMP}`, "password123") };

    const oldActive = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(oldActive, user.id, "member");
    const freshActive = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(freshActive, user.id, "member");
    const silent = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(silent, user.id, "member");

    const mOld = await createMessage(oldActive, user.id, "older message");
    const mFresh = await createMessage(freshActive, user.id, "newer message");
    // Stamps are second-resolution — pin them so the ordering is exact.
    await setMessageCreatedAt(mOld, "2025-01-01 10:00:00");
    await setMessageCreatedAt(mFresh, "2025-01-02 10:00:00");

    const res = await adminListChats({ sortBy: "last_message_at", sortDir: "DESC", limit: 500 });
    const ids = (res.chats || []).map((c) => String(c.id));
    const posOld = ids.indexOf(String(oldActive));
    const posFresh = ids.indexOf(String(freshActive));
    const posSilent = ids.indexOf(String(silent));

    // newest activity at the top, older below
    expect(posFresh).toBeLessThan(posOld);
    // messageless chats sink below every chat that has activity (NULLS LAST)
    expect(posOld).toBeLessThan(posSilent);
    expect(posFresh).toBeLessThan(posSilent);

    // the payload carries the last-activity stamp for the admin UI
    const freshRow = (res.chats || []).find((c) => String(c.id) === String(freshActive));
    expect(freshRow.last_message_at).toBeTruthy();
    const silentRow = (res.chats || []).find((c) => String(c.id) === String(silent));
    expect(silentRow.last_message_at ?? null).toBeNull();
  });

  test("sortBy=last_message_at ASC keeps messageless chats at the bottom too", async () => {
    const user = { id: await createUser(`adm_chats_activity_v_${STAMP}`, "password123") };
    const active = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(active, user.id, "member");
    const silent = await createChat("dm", "dm", { channel: "direct" });
    await addChatMember(silent, user.id, "member");

    await createMessage(active, user.id, "the only active chat");

    const res = await adminListChats({ sortBy: "last_message_at", sortDir: "ASC", limit: 500 });
    const ids = (res.chats || []).map((c) => String(c.id));
    // ASC: the active chat comes before the messageless ones (NULLS LAST).
    expect(ids.indexOf(String(active))).toBeLessThan(ids.indexOf(String(silent)));
  });
});
