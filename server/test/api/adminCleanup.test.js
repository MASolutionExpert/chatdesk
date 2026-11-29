import { describe, test, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/maintenance/cleanup/preview + /cleanup — retention cleanup
// against a REAL PostgreSQL database (fresh per-file database, real
// migrations). Seeds a direct chat and a support/ticket chat with messages,
// files, reads and hides spread across an old / recent window, then verifies:
//
//   - preview counts per scope (messages / tickets / both) without deleting
//   - execute deletes messages + ticket-domain chats whole + their file rows
//   - rows outside the range survive
//   - owner-only enforcement + confirm phrase + validation errors
// ─────────────────────────────────────────────────────────────────────────────

import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
const __pgDb = await setupPgTestDb("adminCleanup");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const { makeApp, makeSessionStore, makeUserStore } = await import(
  "../helpers/makeApp.js"
);
const db = await import("../../db.js");
const { dbKnex } = await import("../../db/knex.js");

// ─── Seed helpers ─────────────────────────────────────────────────────────────

const OWNER = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  username: "0012345678",
  nickname: "Owner",
  role: "owner",
};
const CUSTOMER = {
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  username: "0023456789",
  nickname: "Customer",
  role: "user",
};
const OPERATOR = {
  id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  username: "op100",
  nickname: "Operator",
  role: "operator",
};

const OLD_DAY = "2024-01-15"; // inside every purge window used below
const RECENT_DAY = "2026-06-01"; // outside the 1-year window ending 2026-07-01

async function insertUser(u) {
  await dbKnex("users").insert({
    id: u.id,
    username: u.username,
    nickname: u.nickname,
    role: u.role,
    password_hash: "x",
    created_at: `${OLD_DAY} 10:00:00+00`,
  });
}

async function insertChat({ id, channel, departmentId = null, createdAt }) {
  const row = {
    id,
    name: null,
    type: "dm",
    created_at: createdAt,
  };
  if (channel) {
    row.channel = channel;
    row.department_id = departmentId;
  }
  await dbKnex("chats").insert(row);
}

async function insertMessage({ id, chatId, userId, createdAt }) {
  await dbKnex("chat_messages").insert({
    id,
    chat_id: chatId,
    user_id: userId,
    body: `m${id}`,
    created_at: createdAt,
  });
}

async function insertFile({ id, messageId, storedName, size, createdAt }) {
  await dbKnex("chat_message_files").insert({
    id,
    message_id: messageId,
    kind: "image",
    original_name: `${storedName}.png`,
    stored_name: storedName,
    mime_type: "image/png",
    size_bytes: size,
    created_at: createdAt,
  });
}

function stamp(day, h = 12) {
  return `${day} ${String(h).padStart(2, "0")}:30:00.000+00`;
}

beforeAll(async () => {
  await insertUser(OWNER);
  await insertUser(CUSTOMER);
  await insertUser(OPERATOR);

  // Direct chat (messenger domain): 2 old + 1 recent message, files on the
  // old ones, plus a read row.
  await insertChat({ id: 101, createdAt: stamp(OLD_DAY) });
  await dbKnex("chat_members").insert([
    { chat_id: 101, user_id: OWNER.id },
    { chat_id: 101, user_id: CUSTOMER.id },
  ]);
  await insertMessage({ id: 1, chatId: 101, userId: OWNER.id, createdAt: stamp(OLD_DAY, 9) });
  await insertMessage({ id: 2, chatId: 101, userId: CUSTOMER.id, createdAt: stamp(OLD_DAY, 10) });
  await insertMessage({ id: 3, chatId: 101, userId: OWNER.id, createdAt: stamp(RECENT_DAY, 9) });
  await insertFile({ id: 1, messageId: 1, storedName: "old-dm-file.png", size: 100, createdAt: stamp(OLD_DAY, 9) });
  await insertFile({ id: 2, messageId: 2, storedName: "old-dm-file2.png", size: 250, createdAt: stamp(OLD_DAY, 10) });
  await insertFile({ id: 3, messageId: 3, storedName: "recent-dm-file.png", size: 500, createdAt: stamp(RECENT_DAY, 9) });
  await dbKnex("chat_message_reads").insert({ message_id: 1, user_id: CUSTOMER.id });
  await dbKnex("hidden_chat_messages").insert({ message_id: 1, user_id: CUSTOMER.id });

  // Support/ticket chat created in the OLD window with a ticket row and an
  // old file — the tickets scope deletes the WHOLE chat regardless of the
  // message date, because the CHAT was created inside the range.
  await insertChat({ id: 202, channel: "support", departmentId: 1, createdAt: stamp(OLD_DAY) });
  await dbKnex("chat_members").insert([
    { chat_id: 202, user_id: CUSTOMER.id },
    { chat_id: 202, user_id: OPERATOR.id },
  ]);
  await insertMessage({ id: 11, chatId: 202, userId: CUSTOMER.id, createdAt: stamp(OLD_DAY, 11) });
  await insertMessage({ id: 12, chatId: 202, userId: OPERATOR.id, createdAt: stamp(RECENT_DAY, 11) });
  await insertFile({ id: 11, messageId: 11, storedName: "ticket-file.png", size: 4096, createdAt: stamp(OLD_DAY, 11) });
  await dbKnex("tickets").insert({
    id: "ticket-1",
    chat_id: "202",
    department_id: 1,
    customer_id: CUSTOMER.id,
    operator_id: OPERATOR.id,
    status: "open",
    created_at: stamp(OLD_DAY),
  });

  // A support chat created OUTSIDE the old window (recent) — must survive the
  // 1-year window that ends 2026-07-02.
  await insertChat({ id: 203, channel: "support", departmentId: 1, createdAt: stamp(RECENT_DAY) });
  await dbKnex("chat_members").insert([
    { chat_id: 203, user_id: CUSTOMER.id },
    { chat_id: 203, user_id: OPERATOR.id },
  ]);
  await insertMessage({ id: 21, chatId: 203, userId: CUSTOMER.id, createdAt: stamp(RECENT_DAY, 11) });
  await dbKnex("tickets").insert({
    id: "ticket-2",
    chat_id: "203",
    department_id: 1,
    customer_id: CUSTOMER.id,
    operator_id: OPERATOR.id,
    status: "open",
    created_at: stamp(RECENT_DAY),
  });
});

// ─── Harness ────────────────────────────────────────────────────────────────

function makeOwnerApp() {
  const sessionStore = makeSessionStore();
  sessionStore.createSession(OWNER.id, "owner-session");
  const { app } = makeApp({
    sessionStore,
    userStore: makeUserStore([OWNER, CUSTOMER, OPERATOR]),
    deps: {
      isUserOwner: (userId) => userId === OWNER.id,
      dbConfig: { client: "postgres" },
      adminCleanupPreview: db.adminCleanupPreview,
      adminCleanupExecute: db.adminCleanupExecute,
      removeStoredFileNames: () => {},
      broadcastAll: () => {},
    },
  });
  return app;
}

function makeNonOwnerApp(role = "admin") {
  const actor = { ...OPERATOR, id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", role };
  const sessionStore = makeSessionStore();
  sessionStore.createSession(actor.id, "actor-session");
  const { app } = makeApp({
    sessionStore,
    userStore: makeUserStore([actor]),
    deps: {
      isUserOwner: () => false,
      dbConfig: { client: "postgres" },
      adminCleanupPreview: db.adminCleanupPreview,
      adminCleanupExecute: db.adminCleanupExecute,
    },
  });
  return { app };
}

const post = (app, url, body) =>
  request(app).post(url).set("Cookie", "sid=owner-session").send(body);

// Non-owner requests carry their own session cookie.
const postWith = (app, sid, url, body) =>
  request(app).post(url).set("Cookie", `sid=${sid}`).send(body);

// Range: everything up to 2026-07-01 (inclusive) — covers OLD_DAY + all of
// RECENT_DAY? No: RECENT_DAY is 2026-06-01, also before the boundary. The
// "recent" data is separated in the narrow-window tests below.
const WIDE = { from: "2024-01-01", to: "2026-07-01" };

describe("cleanup API (real Postgres)", () => {
  test("rejects non-owner sessions (403) and requires the confirm phrase", async () => {
    const { app } = makeNonOwnerApp("admin");
    const res = await postWith(app, "actor-session", "/api/admin/maintenance/cleanup/preview", { scope: "messages", ...WIDE });
    expect(res.status).toBe(403);

    const ownerApp = makeOwnerApp();
    const res2 = await post(ownerApp, "/api/admin/maintenance/cleanup", { scope: "messages", ...WIDE });
    expect(res2.status).toBe(400);
    expect(res2.body.error).toMatch(/confirm/i);
  });

  test("validates scope and date inputs", async () => {
    const app = makeOwnerApp();
    const badScope = await post(app, "/api/admin/maintenance/cleanup/preview", { scope: "everything", ...WIDE });
    expect(badScope.status).toBe(400);

    const badDates = await post(app, "/api/admin/maintenance/cleanup/preview", {
      scope: "messages",
      from: "2026-13-40",
      to: "2026-07-01",
    });
    expect(badDates.status).toBe(400);

    const inverted = await post(app, "/api/admin/maintenance/cleanup/preview", {
      scope: "messages",
      from: "2026-07-01",
      to: "2024-01-01",
    });
    expect(inverted.status).toBe(400);
  });

  test("preview counts per scope without deleting anything", async () => {
    const app = makeOwnerApp();

    const msgs = await post(app, "/api/admin/maintenance/cleanup/preview", { scope: "messages", ...WIDE });
    expect(msgs.status).toBe(200);
    // All 6 seeded messages are inside the wide range.
    expect(msgs.body.preview.messages).toBe(6);
    expect(msgs.body.preview.files).toBe(4);
    expect(msgs.body.preview.bytes).toBe(100 + 250 + 500 + 4096);
    expect(msgs.body.preview.chats).toBe(0);
    expect(msgs.body.preview.tickets).toBe(0);

    const tix = await post(app, "/api/admin/maintenance/cleanup/preview", { scope: "tickets", ...WIDE });
    expect(tix.body.preview.chats).toBe(2); // 202 + 203 (both inside wide range)
    expect(tix.body.preview.tickets).toBe(2);
    expect(tix.body.preview.messages).toBe(3); // 11, 12, 21 — every message of both chats
    expect(tix.body.preview.files).toBe(1);
    expect(tix.body.preview.bytes).toBe(4096);

    const both = await post(app, "/api/admin/maintenance/cleanup/preview", { scope: "both", ...WIDE });
    expect(both.body.preview.messages).toBe(6);
    expect(both.body.preview.chats).toBe(2);

    // Nothing was deleted by any preview.
    expect(Number((await dbKnex("chat_messages").count("* as c").first()).c)).toBe(6);
    expect(Number((await dbKnex("chats").count("* as c").first()).c)).toBe(3);
  });

  test("narrow window: messages scope counts only in-range messages", async () => {
    const app = makeOwnerApp();
    // Only the OLD window (up to end of 2024-01-16): messages 1, 2 (dm) + 11 (ticket chat).
    const res = await post(app, "/api/admin/maintenance/cleanup/preview", {
      scope: "messages",
      from: "2024-01-01",
      to: "2024-01-16",
    });
    expect(res.body.preview.messages).toBe(3);
    expect(res.body.preview.files).toBe(3); // old-dm-file, old-dm-file2, ticket-file
    expect(res.body.preview.bytes).toBe(100 + 250 + 4096);
  });

  test("execute tickets scope: deletes support chats whole, keeps direct chat", async () => {
    const app = makeOwnerApp();
    // Range covering ONLY the old support chat creation.
    const res = await post(app, "/api/admin/maintenance/cleanup", {
      scope: "tickets",
      from: "2024-01-01",
      to: "2024-01-16",
      confirm: "purge history",
    });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ deletedChats: 1, deletedTickets: 1, deletedMessages: 2 });

    // The old support chat and everything on it is gone — including its
    // RECENT message (whole-chat deletion).
    expect(await dbKnex("chats").where({ id: 202 }).first()).toBeUndefined();
    expect(await dbKnex("tickets").where({ id: "ticket-1" }).first()).toBeUndefined();
    expect(await dbKnex("chat_members").where({ chat_id: 202 }).first()).toBeUndefined();
    expect(Number((await dbKnex("chat_messages").where({ chat_id: 202 }).count("* as c").first()).c)).toBe(0);
    expect(await dbKnex("chat_message_files").where({ stored_name: "ticket-file.png" }).first()).toBeUndefined();

    // The recent support chat survives untouched.
    expect(await dbKnex("chats").where({ id: 203 }).first()).toBeTruthy();
    expect(await dbKnex("tickets").where({ id: "ticket-2" }).first()).toBeTruthy();

    // The direct chat survives entirely.
    expect(Number((await dbKnex("chat_messages").where({ chat_id: 101 }).count("* as c").first()).c)).toBe(3);
  });

  test("execute messages scope: deletes only in-range messages, keeps chats", async () => {
    const app = makeOwnerApp();
    // Direct chat messages 1, 2 are old; message 3 is recent (2026-06-01).
    const res = await post(app, "/api/admin/maintenance/cleanup", {
      scope: "messages",
      from: "2024-01-01",
      to: "2024-01-16",
      confirm: "purge history",
    });
    expect(res.status).toBe(200);
    expect(res.body.summary.deletedMessages).toBe(2); // messages 1, 2
    expect(res.body.summary.deletedChats).toBe(0);

    expect(await dbKnex("chat_messages").where({ id: 1 }).first()).toBeUndefined();
    expect(await dbKnex("chat_messages").where({ id: 2 }).first()).toBeUndefined();
    expect(await dbKnex("chat_messages").where({ id: 3 }).first()).toBeTruthy();
    expect(await dbKnex("chat_message_files").where({ stored_name: "old-dm-file.png" }).first()).toBeUndefined();
    expect(await dbKnex("chat_message_files").where({ stored_name: "recent-dm-file.png" }).first()).toBeTruthy();
    // Reads/hides on deleted messages are gone; chat + membership remain.
    expect(await dbKnex("chat_message_reads").where({ message_id: 1 }).first()).toBeUndefined();
    expect(await dbKnex("hidden_chat_messages").where({ message_id: 1 }).first()).toBeUndefined();
    expect(await dbKnex("chats").where({ id: 101 }).first()).toBeTruthy();
    expect(Number((await dbKnex("chat_members").where({ chat_id: 101 }).count("* as c").first()).c)).toBe(2);
  });

  test("execute both scope: union purge in one call", async () => {
    const app = makeOwnerApp();
    const res = await post(app, "/api/admin/maintenance/cleanup", {
      scope: "both",
      from: "2026-06-01",
      to: "2026-06-01",
      confirm: "purge history",
    });
    expect(res.status).toBe(200);
    // Range = the single day 2026-06-01: direct message 3, plus the WHOLE
    // recent support chat 203 (created that day → its message 21 too). The
    // old support chat 202 was already purged by the tickets-scope test above
    // (scopes are stateful in this suite).
    expect(res.body.summary.deletedMessages).toBe(2);
    expect(res.body.summary.deletedChats).toBe(1);
    expect(res.body.summary.deletedTickets).toBe(1);

    expect(await dbKnex("chat_messages").where({ id: 3 }).first()).toBeUndefined();
    expect(await dbKnex("chats").where({ id: 203 }).first()).toBeUndefined();
    expect(await dbKnex("tickets").where({ id: "ticket-2" }).first()).toBeUndefined();
    // Only the emptied direct chat shell remains.
    expect(Number((await dbKnex("chat_messages").count("* as c").first()).c)).toBe(0);
    expect(Number((await dbKnex("chats").count("* as c").first()).c)).toBe(1);
  });
});
