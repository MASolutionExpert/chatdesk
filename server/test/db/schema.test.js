import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { createTestDb } from "./testDbHelper.js";

// Postgres mode: tableExists/hasColumn on the open handle are async.
describe("Database Schema Integration", () => {
  let dbHelper = null;

  beforeEach(async () => {
    dbHelper = await createTestDb();
  });

  afterEach(async () => {
    if (dbHelper) {
      try {
        await dbHelper.close();
      } catch {}
      dbHelper = null;
    }
  });

  test("creates all key tables in the database", async () => {
    const keyTables = [
      "meta",
      "users",
      "chats",
      "chat_members",
      "chat_messages",
      "hidden_chats",
      "sessions",
      "push_subscriptions",
      "remote_channel_sources",
      "remote_channel_queue",
      "app_settings",
    ];

    for (const table of keyTables) {
      expect(await dbHelper.tableExists(table), `table ${table} exists`).toBe(
        true,
      );
    }
  });

  test("creates expected columns on key tables", async () => {
    // users table
    expect(await dbHelper.hasColumn("users", "id")).toBe(true);
    expect(await dbHelper.hasColumn("users", "username")).toBe(true);
    expect(await dbHelper.hasColumn("users", "password_hash")).toBe(true);
    expect(await dbHelper.hasColumn("users", "role")).toBe(true);
    expect(await dbHelper.hasColumn("users", "verified")).toBe(true);
    expect(await dbHelper.hasColumn("users", "banned")).toBe(true);

    // chats table
    expect(await dbHelper.hasColumn("chats", "id")).toBe(true);
    expect(await dbHelper.hasColumn("chats", "name")).toBe(true);
    expect(await dbHelper.hasColumn("chats", "type")).toBe(true);
    expect(await dbHelper.hasColumn("chats", "allow_member_invites")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("chats", "verified")).toBe(true);

    // chat_members table
    expect(await dbHelper.hasColumn("chat_members", "chat_id")).toBe(true);
    expect(await dbHelper.hasColumn("chat_members", "user_id")).toBe(true);
    expect(await dbHelper.hasColumn("chat_members", "role")).toBe(true);

    // chat_messages table
    expect(await dbHelper.hasColumn("chat_messages", "id")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "chat_id")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "user_id")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "body")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "client_request_id")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("chat_messages", "edited")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "edited_body")).toBe(true);
    expect(await dbHelper.hasColumn("chat_messages", "hidden_everyone_at")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("chat_messages", "expires_at")).toBe(true);

    // remote_channel_sources table
    expect(await dbHelper.hasColumn("remote_channel_sources", "id")).toBe(true);
    expect(await dbHelper.hasColumn("remote_channel_sources", "chat_id")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("remote_channel_sources", "provider")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("remote_channel_sources", "paused")).toBe(
      true,
    );

    // remote_channel_queue table
    expect(await dbHelper.hasColumn("remote_channel_queue", "id")).toBe(true);
    expect(await dbHelper.hasColumn("remote_channel_queue", "source_id")).toBe(
      true,
    );
    expect(await dbHelper.hasColumn("remote_channel_queue", "status")).toBe(
      true,
    );

    // app_settings table
    expect(await dbHelper.hasColumn("app_settings", "key")).toBe(true);
    expect(await dbHelper.hasColumn("app_settings", "value")).toBe(true);
  });
});
