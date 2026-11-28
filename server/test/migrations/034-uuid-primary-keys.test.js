import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";
import { openDatabase } from "../../scripts/_db-admin.js";
import { migrations } from "../../migrations/index.js";
import { isValidUuid, generateUuid } from "../../lib/uuidUtils.js";

// ─────────────────────────────────────────────────────────────────────────────
// Migration 036: UUID Primary Keys (PostgreSQL path).
//
// Guarantees pinned here:
//   * integer PKs are converted to UUID TEXT with NULL-uuid backfill;
//   * FK columns are remapped consistently via joins;
//   * orphaned FK references become NULL instead of failing the migration;
//   * orphaned rows (references to deleted users) are cleaned safely;
//   * the idempotency guard makes a rerun a no-op.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("migrations036uuid");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const sortedMigrations = [...migrations].sort((a, b) => a.version - b.version);

let api = null;

async function freshContext() {
  if (api) {
    try { await api.close(); } catch {}
    api = null;
  }
  api = await openDatabase({ skipMigrations: true });
  await api.run(`DO $$ DECLARE r record; BEGIN
    FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
      EXECUTE 'DROP TABLE IF EXISTS public.' || quote_ident(r.tablename) || ' CASCADE';
    END LOOP; END $$;`);
  await api.close();
  api = await openDatabase({ skipMigrations: true });
  return api;
}

async function setupDbUpTo35() {
  await freshContext();
  for (const m of sortedMigrations) {
    if (m.version < 36) {
      await m.up(api.migrationContext);

      // Flush the context's queued statement chain (sync migrations do not
      // await their own db.run calls).
      await api.migrationContext.db.run("SELECT 1");
      await api.setSchemaVersion(m.version);
    }
  }
  return api;
}

const m36 = () => migrations.find((m) => m.version === 36);

describe("Migration 036: UUID Primary Keys (PostgreSQL)", () => {
  test("backfill handles NULL uuid rows", async () => {
    const dbInst = await setupDbUpTo35();
    const ctx = dbInst.migrationContext;

    ctx.db.run("INSERT INTO users (username, password_hash) VALUES ('user_null_uuid', 'hash')");
    ctx.db.run("INSERT INTO chats (name, type) VALUES ('chat_null_uuid', 'dm')");
    ctx.db.run(
      "INSERT INTO chat_messages (chat_id, user_id, body) VALUES (1, 1, 'hello')",
    );
    await ctx.db.run("SELECT 1"); // flush the queued writes

    await m36().up(ctx);

    const users = await ctx.getAll("SELECT id FROM users WHERE username = 'user_null_uuid'");
    expect(users.length).toBe(1);
    expect(isValidUuid(users[0].id)).toBe(true);

    const chats = await ctx.getAll("SELECT id FROM chats WHERE name = 'chat_null_uuid'");
    expect(chats.length).toBe(1);
    expect(isValidUuid(chats[0].id)).toBe(true);

    const messages = await ctx.getAll(
      "SELECT id, chat_id, user_id FROM chat_messages WHERE body = 'hello'",
    );
    expect(messages.length).toBe(1);
    expect(isValidUuid(messages[0].id)).toBe(true);
    expect(isValidUuid(messages[0].chat_id)).toBe(true);
    expect(isValidUuid(messages[0].user_id)).toBe(true);
  });

  test("FK conversion produces correct UUID references via joins", async () => {
    const dbInst = await setupDbUpTo35();
    const ctx = dbInst.migrationContext;
    ctx.db.run("ALTER TABLE users ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chats ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chat_messages ADD COLUMN uuid TEXT");

    const aliceUuid = "11111111-1111-4111-a111-111111111111";
    const bobUuid = "22222222-2222-4222-a222-222222222222";
    const chatUuid = "33333333-3333-4333-a333-333333333333";
    const msg1Uuid = "44444444-4444-4444-a444-444444444444";
    const msg2Uuid = "55555555-5555-4555-a555-555555555555";

    ctx.db.run(
      "INSERT INTO users (id, username, password_hash, uuid) VALUES (10, 'alice', 'hash', ?)",
      [aliceUuid],
    );
    ctx.db.run(
      "INSERT INTO users (id, username, password_hash, uuid) VALUES (20, 'bob', 'hash', ?)",
      [bobUuid],
    );
    ctx.db.run(
      "INSERT INTO chats (id, name, type, created_by_user_id, uuid) VALUES (100, 'group', 'group', 10, ?)",
      [chatUuid],
    );
    ctx.db.run("INSERT INTO chat_members (chat_id, user_id, role) VALUES (100, 10, 'owner')");
    ctx.db.run("INSERT INTO chat_members (chat_id, user_id, role) VALUES (100, 20, 'member')");
    ctx.db.run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, uuid) VALUES (1000, 100, 10, 'first msg', ?)",
      [msg1Uuid],
    );
    ctx.db.run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, reply_to_message_id, uuid) VALUES (1001, 100, 20, 'reply msg', 1000, ?)",
      [msg2Uuid],
    );
    await ctx.db.run("SELECT 1");

    await m36().up(ctx);

    const alice = (await ctx.getAll("SELECT id FROM users WHERE username = 'alice'"))[0];
    expect(alice.id).toBe(aliceUuid);

    const chat = (
      await ctx.getAll("SELECT id, created_by_user_id FROM chats WHERE id = ?", [chatUuid])
    )[0];
    expect(chat.id).toBe(chatUuid);
    expect(chat.created_by_user_id).toBe(aliceUuid);

    const members = await ctx.getAll(
      "SELECT chat_id, user_id, role FROM chat_members WHERE chat_id = ?",
      [chatUuid],
    );
    expect(members.length).toBe(2);
    expect(members).toEqual(
      expect.arrayContaining([
        { chat_id: chatUuid, user_id: aliceUuid, role: "owner" },
        { chat_id: chatUuid, user_id: bobUuid, role: "member" },
      ]),
    );

    const msg2 = (
      await ctx.getAll(
        "SELECT id, chat_id, user_id, reply_to_message_id FROM chat_messages WHERE id = ?",
        [msg2Uuid],
      )
    )[0];
    expect(msg2.chat_id).toBe(chatUuid);
    expect(msg2.user_id).toBe(bobUuid);
    expect(msg2.reply_to_message_id).toBe(msg1Uuid);
  });

  test("orphaned FKs become NULL or are safely handled", async () => {
    const dbInst = await setupDbUpTo35();
    const ctx = dbInst.migrationContext;
    ctx.db.run("ALTER TABLE users ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chats ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chat_messages ADD COLUMN uuid TEXT");

    const chatUuid = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
    const msgUuid = "bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb";

    ctx.db.run(
      "INSERT INTO users (id, username, password_hash, uuid) VALUES (1, 'valid_user', 'hash', '11111111-1111-4111-a111-111111111111')",
    );
    // Chat with created_by_user_id referencing a non-existent user 9999
    // (the column carries no FK constraint — historical legacy data).
    ctx.db.run(
      "INSERT INTO chats (id, name, type, created_by_user_id, uuid) VALUES (1, 'orphaned_creator_chat', 'dm', 9999, ?)",
      [chatUuid],
    );
    ctx.db.run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, forwarded_from_chat_id, uuid) VALUES (1, 1, 1, 'msg with orphaned forward', 8888, ?)",
      [msgUuid],
    );
    await ctx.db.run("SELECT 1");

    await expect(m36().up(ctx)).resolves.toBeUndefined();

    const chat = (
      await ctx.getAll("SELECT created_by_user_id FROM chats WHERE id = ?", [chatUuid])
    )[0];
    expect(chat.created_by_user_id).toBeNull();

    const msg = (
      await ctx.getAll("SELECT forwarded_from_chat_id FROM chat_messages WHERE id = ?", [msgUuid])
    )[0];
    expect(msg.forwarded_from_chat_id).toBeNull();
  });

  test("handles orphaned user_id in chat_messages from deleted users", async () => {
    const dbInst = await setupDbUpTo35();
    const ctx = dbInst.migrationContext;
    ctx.db.run("ALTER TABLE users ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chats ADD COLUMN uuid TEXT");
    ctx.db.run("ALTER TABLE chat_messages ADD COLUMN uuid TEXT");

    const userUuid = "11111111-1111-4111-a111-111111111111";
    const chatUuid = "22222222-2222-4222-a222-222222222222";
    const orphanedMsgUuid = "33333333-3333-4333-a333-333333333333";

    ctx.db.run(
      "INSERT INTO users (id, username, password_hash, uuid) VALUES (1, 'active_user', 'hash', ?)",
      [userUuid],
    );
    ctx.db.run(
      "INSERT INTO users (id, username, password_hash, uuid) VALUES (2, 'to_be_deleted', 'hash', ?)",
      [generateUuid()],
    );
    ctx.db.run("INSERT INTO chats (id, name, type, uuid) VALUES (1, 'general', 'group', ?)", [
      chatUuid,
    ]);
    ctx.db.run(
      "INSERT INTO chat_messages (id, chat_id, user_id, body, uuid) VALUES (1, 1, 2, 'hello from deleted user', ?)",
      [orphanedMsgUuid],
    );
    ctx.db.run("INSERT INTO sessions (id, user_id, token) VALUES (1, 1, 'tok_active')");
    ctx.db.run("INSERT INTO sessions (id, user_id, token) VALUES (2, 2, 'tok_orphaned')");
    await ctx.db.run("SELECT 1");

    // User 2 gets deleted while messages remain (admin hard-delete path:
    // the referencing FK constraints are dropped first, as db.js does).
    await ctx.db.run('ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_user_id_fkey');
    await ctx.db.run('ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_user_id_fkey');
    await ctx.db.run("DELETE FROM users WHERE id = 2");

    await expect(m36().up(ctx)).resolves.not.toThrow();

    const msg = (
      await ctx.getAll(
        "SELECT id, chat_id, user_id, body FROM chat_messages WHERE id = ?",
        [orphanedMsgUuid],
      )
    )[0];
    expect(msg).toBeDefined();
    expect(msg.chat_id).toBe(chatUuid);
    expect(msg.user_id).toBeNull();
    expect(msg.body).toBe("hello from deleted user");

    const sessionActive = (
      await ctx.getAll("SELECT user_id, token FROM sessions WHERE token = 'tok_active'")
    )[0];
    expect(sessionActive).toBeDefined();
    expect(sessionActive.user_id).toBe(userUuid);

    const sessionOrphaned = await ctx.getAll(
      "SELECT user_id, token FROM sessions WHERE token = 'tok_orphaned'",
    );
    expect(sessionOrphaned.length).toBe(0);
  });

  test("idempotency guard (safe to run on already-migrated DB)", async () => {
    const dbInst = await setupDbUpTo35();
    const ctx = dbInst.migrationContext;

    await m36().up(ctx);
    const usersFirst = await ctx.getAll("SELECT id FROM users ORDER BY id");

    await expect(m36().up(ctx)).resolves.toBeUndefined();

    const usersSecond = await ctx.getAll("SELECT id FROM users ORDER BY id");
    expect(usersSecond).toEqual(usersFirst);
  });
});
