import { generateUuid } from "../lib/uuidUtils.js";

/**
 * Migration 036: Convert integer PKs to UUID TEXT primary keys.
 *
 * PostgreSQL-only: in-place ALTER COLUMN TYPE with FK constraint management.
 *
 * Idempotency: if `users.id` is already TEXT, skip.
 *
 * ATOMICITY: the migration runs inside a transaction (ctx.transaction → a
 * single knex trx connection). DDL is transactional on PostgreSQL, so a
 * crash/failure midway rolls back to the pre-migration state and a retry is
 * possible. Without this, a PG failure left FK columns TEXT while users.id
 * was still INTEGER (every rerun then failed permanently on `text = integer`).
 */
export const migration036UuidPrimaryKeys = {
  version: 36,
  up: (ctx) => postgresUp(ctx),
};


// =============================================================================
// PostgreSQL implementation
// =============================================================================

async function postgresUp(ctx) {
  const { getAll } = ctx;

  // ─── Idempotency guard (runs OUTSIDE the transaction) ───────────────────
  const colInfo = await getAll(
    "SELECT data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'id'",
  );
  const colRows = Array.isArray(colInfo) ? colInfo : [];
  if (
    colRows.length > 0 &&
    /text|character varying|uuid/i.test(String(colRows[0].data_type || ""))
  ) {
    return; // Already migrated
  }

  // ─── Transactional body ──────────────────────────────────────────────────
  // The destructive conversion must run on ONE connection: knex .raw() pulls
  // from the pool, so BEGIN/COMMIT sent as plain statements would land on
  // arbitrary clients. ctx.transaction (provided by the migration runners in
  // db.js / scripts/_db-admin.js) binds every statement to a single trx.
  if (typeof ctx.transaction === "function") {
    return ctx.transaction((txCtx) => postgresUpInner(txCtx));
  }
  // Fallback for contexts without transaction support (older custom tooling):
  // proceed without a wrapper rather than refusing to migrate.
  return postgresUpInner(ctx);
}

async function postgresUpInner(ctx) {
  const { db, getAll, hasColumn } = ctx;

  // ─── Phase 1: Add uuid columns and backfill ────────────────────────────
  if (!hasColumn("users", "uuid")) {
    await db.run("ALTER TABLE users ADD COLUMN uuid TEXT");
  }
  if (!hasColumn("chats", "uuid")) {
    await db.run("ALTER TABLE chats ADD COLUMN uuid TEXT");
  }
  if (!hasColumn("chat_messages", "uuid")) {
    await db.run("ALTER TABLE chat_messages ADD COLUMN uuid TEXT");
  }

  await backfillNullUuidsPg(db, getAll, "users");
  await backfillNullUuidsPg(db, getAll, "chats");
  await backfillNullUuidsPg(db, getAll, "chat_messages");

  // ─── Phase 2: Create temporary mapping tables ──────────────────────────
  // These let us convert FK integer values -> UUID text in referencing tables.
  // Pre-drop first: under the non-transactional fallback path a previous
  // failed run may have left the TEMP tables alive on the pooled session.
  await db.run("DROP TABLE IF EXISTS _map_users");
  await db.run("DROP TABLE IF EXISTS _map_chats");
  await db.run("DROP TABLE IF EXISTS _map_messages");
  await db.run("CREATE TEMP TABLE _map_users (old_id INTEGER PRIMARY KEY, new_id TEXT NOT NULL)");
  await db.run("INSERT INTO _map_users (old_id, new_id) SELECT id, uuid FROM users");

  await db.run("CREATE TEMP TABLE _map_chats (old_id INTEGER PRIMARY KEY, new_id TEXT NOT NULL)");
  await db.run("INSERT INTO _map_chats (old_id, new_id) SELECT id, uuid FROM chats");

  await db.run("CREATE TEMP TABLE _map_messages (old_id INTEGER PRIMARY KEY, new_id TEXT NOT NULL)");
  await db.run("INSERT INTO _map_messages (old_id, new_id) SELECT id, uuid FROM chat_messages");

  // ─── Phase 3: Drop FK constraints referencing core tables ────────────
  const allFks = await getAll(`
    SELECT tc.constraint_name, tc.table_name
    FROM information_schema.table_constraints tc
    JOIN information_schema.constraint_column_usage ccu
      ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND tc.table_schema = 'public'
      AND (
        (ccu.table_name = 'users' AND ccu.column_name = 'id')
        OR (ccu.table_name = 'chats' AND ccu.column_name = 'id')
        OR (ccu.table_name = 'chat_messages' AND ccu.column_name = 'id')
      )
  `);
  const fkList = Array.isArray(allFks) ? allFks : [];
  for (const fk of fkList) {
    await db.run(`ALTER TABLE "${fk.table_name}" DROP CONSTRAINT IF EXISTS "${fk.constraint_name}"`);
  }

  // ─── Phase 4: Convert FK columns in referencing tables ──────────────
  // For tables with composite PKs that include FK columns, we need to
  // drop the PK first, convert columns, then recreate.

  // Drop composite PKs on affected tables before column conversion
  const compositePkTables = [
    "chat_members", "chat_left_members", "chat_message_reads",
    "hidden_chat_messages", "chat_mutes", "hidden_chats", "group_removed_members",
  ];
  for (const table of compositePkTables) {
    await dropPrimaryKeyPg(db, getAll, table);
  }

  // --- Tables referencing users.id ---
  const userFkColumns = [
    { table: "chat_members", col: "user_id" },
    { table: "chat_left_members", col: "user_id" },
    { table: "chat_messages", col: "user_id" },
    { table: "chat_messages", col: "read_by_user_id" },
    { table: "chat_messages", col: "forwarded_from_user_id" },
    { table: "chat_message_reads", col: "user_id" },
    { table: "hidden_chat_messages", col: "user_id" },
    { table: "hidden_chats", col: "user_id" },
    { table: "chat_mutes", col: "user_id" },
    { table: "group_removed_members", col: "user_id" },
    { table: "push_subscriptions", col: "user_id" },
    { table: "chats", col: "created_by_user_id" },
    { table: "sessions", col: "user_id" },
  ];

  for (const { table, col } of userFkColumns) {
    if (hasColumn(table, col)) {
      await convertFkColumnPg(db, table, col, "_map_users");
    }
  }

  // group_removed_members.removed_by_user_id
  if (hasColumn("group_removed_members", "removed_by_user_id")) {
    await convertFkColumnPg(db, "group_removed_members", "removed_by_user_id", "_map_users");
  }

  // --- Tables referencing chats.id ---
  const chatFkColumns = [
    { table: "chat_members", col: "chat_id" },
    { table: "chat_left_members", col: "chat_id" },
    { table: "chat_messages", col: "chat_id" },
    { table: "chat_messages", col: "forwarded_from_chat_id" },
    { table: "chat_mutes", col: "chat_id" },
    { table: "hidden_chats", col: "chat_id" },
    { table: "group_removed_members", col: "chat_id" },
    { table: "remote_channel_sources", col: "chat_id" },
  ];

  for (const { table, col } of chatFkColumns) {
    if (hasColumn(table, col)) {
      await convertFkColumnPg(db, table, col, "_map_chats");
    }
  }

  // --- Tables referencing chat_messages.id ---
  const messageFkColumns = [
    { table: "chat_messages", col: "reply_to_message_id" },
    { table: "chat_message_reads", col: "message_id" },
    { table: "chat_message_files", col: "message_id" },
    { table: "hidden_chat_messages", col: "message_id" },
  ];

  for (const { table, col } of messageFkColumns) {
    if (hasColumn(table, col)) {
      await convertFkColumnPg(db, table, col, "_map_messages");
    }
  }

  // Delete any orphaned rows before recreating composite primary keys and clean up invalid references
  await db.run("DELETE FROM chat_members WHERE chat_id IS NULL OR user_id IS NULL");
  await db.run("DELETE FROM chat_left_members WHERE chat_id IS NULL OR user_id IS NULL");
  await db.run("DELETE FROM chat_message_reads WHERE message_id IS NULL OR user_id IS NULL");
  await db.run("DELETE FROM hidden_chat_messages WHERE user_id IS NULL OR message_id IS NULL");
  await db.run("DELETE FROM chat_mutes WHERE user_id IS NULL OR chat_id IS NULL");
  await db.run("DELETE FROM hidden_chats WHERE user_id IS NULL OR chat_id IS NULL");
  await db.run("DELETE FROM group_removed_members WHERE chat_id IS NULL OR user_id IS NULL");
  if (hasColumn("sessions", "user_id")) {
    await db.run("DELETE FROM sessions WHERE user_id IS NULL");
  }
  if (hasColumn("chat_message_files", "message_id")) {
    await db.run("DELETE FROM chat_message_files WHERE message_id IS NULL");
  }
  if (hasColumn("chat_messages", "chat_id")) {
    await db.run("DELETE FROM chat_messages WHERE chat_id IS NULL");
  }

  // Recreate composite PKs
  await db.run("ALTER TABLE chat_members ADD PRIMARY KEY (chat_id, user_id)");
  await db.run("ALTER TABLE chat_left_members ADD PRIMARY KEY (chat_id, user_id)");
  await db.run("ALTER TABLE chat_message_reads ADD PRIMARY KEY (message_id, user_id)");
  await db.run("ALTER TABLE hidden_chat_messages ADD PRIMARY KEY (user_id, message_id)");
  await db.run("ALTER TABLE chat_mutes ADD PRIMARY KEY (user_id, chat_id)");
  await db.run("ALTER TABLE hidden_chats ADD PRIMARY KEY (user_id, chat_id)");
  await db.run("ALTER TABLE group_removed_members ADD PRIMARY KEY (chat_id, user_id)");

  // ─── Phase 5: Convert the 3 primary key columns ────────────────────────
  // Drop PKs
  await dropPrimaryKeyPg(db, getAll, "users");
  await dropPrimaryKeyPg(db, getAll, "chats");
  await dropPrimaryKeyPg(db, getAll, "chat_messages");

  // Drop default (serial sequence)
  await db.run("ALTER TABLE users ALTER COLUMN id DROP DEFAULT");
  await db.run("ALTER TABLE chats ALTER COLUMN id DROP DEFAULT");
  await db.run("ALTER TABLE chat_messages ALTER COLUMN id DROP DEFAULT");

  // Convert type using the uuid column value
  await db.run("ALTER TABLE users ALTER COLUMN id TYPE TEXT USING uuid");
  await db.run("ALTER TABLE chats ALTER COLUMN id TYPE TEXT USING uuid");
  await db.run("ALTER TABLE chat_messages ALTER COLUMN id TYPE TEXT USING uuid");

  // Re-add primary keys
  await db.run("ALTER TABLE users ADD PRIMARY KEY (id)");
  await db.run("ALTER TABLE chats ADD PRIMARY KEY (id)");
  await db.run("ALTER TABLE chat_messages ADD PRIMARY KEY (id)");

  // Drop uuid columns (no longer needed)
  await db.run("ALTER TABLE users DROP COLUMN uuid");
  await db.run("ALTER TABLE chats DROP COLUMN uuid");
  await db.run("ALTER TABLE chat_messages DROP COLUMN uuid");

  // Drop orphaned sequences
  await db.run("DROP SEQUENCE IF EXISTS users_id_seq");
  await db.run("DROP SEQUENCE IF EXISTS chats_id_seq");
  await db.run("DROP SEQUENCE IF EXISTS chat_messages_id_seq");

  // ─── Phase 6: Drop temp mapping tables ─────────────────────────────────
  await db.run("DROP TABLE IF EXISTS _map_users");
  await db.run("DROP TABLE IF EXISTS _map_chats");
  await db.run("DROP TABLE IF EXISTS _map_messages");

  // ─── Phase 7: Recreate indexes ────────────────────────────────────────
  await db.run("CREATE INDEX IF NOT EXISTS idx_users_username ON users(username)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chats_type ON chats(type)");
  await db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_group_username ON chats(group_username)");
  await db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_chats_invite_token ON chats(invite_token)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_chat_id ON chat_messages(chat_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_user_id ON chat_messages(user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at ON chat_messages(created_at)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_messages_chat_time ON chat_messages(chat_id, created_at)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_messages_reply_to ON chat_messages(reply_to_message_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_expires_at ON chat_messages(expires_at)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_hidden_everyone ON chat_messages(hidden_everyone_at)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_forwarded_from_chat ON chat_messages(forwarded_from_chat_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_messages_forwarded_from_user ON chat_messages(forwarded_from_user_id)");
  await db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_client_request ON chat_messages(chat_id, user_id, client_request_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_members_user ON chat_members(user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_left_members_user ON chat_left_members(user_id, chat_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_hidden_chat_messages_user ON hidden_chat_messages(user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_hidden_chat_messages_message ON hidden_chat_messages(message_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_message_reads_message ON chat_message_reads(message_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_message_reads_user ON chat_message_reads(user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_message_files_message_id ON chat_message_files(message_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_remote_channel_sources_provider_enabled ON remote_channel_sources(provider, enabled)");
  await db.run("CREATE UNIQUE INDEX IF NOT EXISTS remote_channel_sources_chat_id_key ON remote_channel_sources(chat_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_chat_mutes_chat_user ON chat_mutes(chat_id, user_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_hidden_chats_user ON hidden_chats(user_id, chat_id)");
  await db.run("CREATE INDEX IF NOT EXISTS idx_group_removed_members_user ON group_removed_members(user_id, chat_id)");
}

/**
 * Convert an integer FK column to TEXT using a mapping table.
 * Strategy: add _new col, populate from map, drop old, rename new.
 */
async function convertFkColumnPg(db, table, col, mapTable) {
  const tmpCol = `${col}__new`;
  await db.run(`ALTER TABLE "${table}" ADD COLUMN "${tmpCol}" TEXT`);
  await db.run(`
    UPDATE "${table}" t
    SET "${tmpCol}" = m.new_id
    FROM ${mapTable} m
    WHERE t."${col}" = m.old_id
  `);
  await db.run(`ALTER TABLE "${table}" DROP COLUMN "${col}"`);
  await db.run(`ALTER TABLE "${table}" RENAME COLUMN "${tmpCol}" TO "${col}"`);
}

async function dropPrimaryKeyPg(db, getAll, tableName) {
  const pkRows = await getAll(`
    SELECT constraint_name FROM information_schema.table_constraints
    WHERE table_schema = 'public' AND table_name = '${tableName}' AND constraint_type = 'PRIMARY KEY'
  `);
  const pks = Array.isArray(pkRows) ? pkRows : [];
  for (const pk of pks) {
    await db.run(`ALTER TABLE "${tableName}" DROP CONSTRAINT "${pk.constraint_name}"`);
  }
}

async function backfillNullUuidsPg(db, getAll, table) {
  const rows = await getAll(`SELECT id FROM ${table} WHERE uuid IS NULL`);
  const nullRows = Array.isArray(rows) ? rows : [];
  for (const row of nullRows) {
    await db.run(`UPDATE ${table} SET uuid = '${generateUuid()}' WHERE id = ${row.id}`);
  }
}


