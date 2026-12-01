import fs from 'node:fs'
import path from 'node:path'
import dotenv from 'dotenv'
import { dataDir, serverDir } from './_cli.js'
import { migrations } from '../migrations/index.js'
import { createKnexInstance } from '../db/knex.js'

dotenv.config({ path: path.join(serverDir, '..', '.env'), quiet: true })
dotenv.config({ path: path.join(serverDir, '.env'), override: true, quiet: true })

export const uploadsDir = path.join(dataDir, 'uploads', 'messages')
export const avatarUploadsDir = path.join(dataDir, 'uploads', 'avatars')

const USER_COLORS = [
  '#10b981',
  '#0ea5e9',
  '#f97316',
  '#8b5cf6',
  '#ef4444',
  '#14b8a6',
  '#f59e0b',
  '#3b82f6',
  '#84cc16',
  '#ec4899',
]

function getPostgresRows(result) {
  const rows = Array.isArray(result) ? result : result?.rows || []
  return rows.length === 1 && Array.isArray(rows[0]?.rows) ? rows[0].rows : rows
}

function updateSchemaSetsFromSql(sql, tablesSet, columnsSet) {
  if (!sql || typeof sql !== 'string') return

  for (const statement of sql.split(';')) {
    const trimmed = statement.trim()
    if (!trimmed) continue

    const createMatch = trimmed.match(
      /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`']?([a-zA-Z0-9_]+)["`']?\s*\(([\s\S]+)\)/i,
    )
    if (createMatch) {
      const tableName = createMatch[1].toLowerCase()
      tablesSet.add(tableName)
      for (const column of createMatch[2].split(',')) {
        const columnMatch = column.trim().match(/^(["`']?)([a-zA-Z0-9_]+)\1/)
        if (columnMatch && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)$/i.test(columnMatch[2])) {
          columnsSet.add(`${tableName}.${columnMatch[2].toLowerCase()}`)
        }
      }
    }

    const alterMatch = trimmed.match(
      /ALTER\s+TABLE\s+["`']?([a-zA-Z0-9_]+)["`']?\s+ADD\s+(?:COLUMN\s+)?["`']?([a-zA-Z0-9_]+)["`']?/i,
    )
    if (alterMatch) {
      const tableName = alterMatch[1].toLowerCase()
      tablesSet.add(tableName)
      columnsSet.add(`${tableName}.${alterMatch[2].toLowerCase()}`)
    }
  }
}

const CRITICAL_TABLES = [
  'admin_audit_logs',
  'app_settings',
  'chat_left_members',
  'chat_members',
  'chat_message_files',
  'chat_message_reads',
  'chat_messages',
  'chat_mutes',
  'chats',
  'departments',
  'group_removed_members',
  'hidden_chat_messages',
  'hidden_chats',
  'meta',
  'pending_presigned_uploads',
  'push_subscriptions',
  'remote_channel_provider_state',
  'remote_channel_queue',
  'remote_channel_sources',
  'sessions',
  'tickets',
  'users',
]

// Tables must exist for ChatDesk to boot; the self-heal re-run of the
// idempotent migrations only kicks in when one of these is missing.
function missingCriticalTables(tablesSet) {
  return CRITICAL_TABLES.filter((table) => !tablesSet.has(table))
}

/**
 * Open the PostgreSQL database for admin/CLI tooling.
 *
 * Accepted (kept for call-site compatibility, no longer meaningful in
 * Postgres-only mode and ignored): inMemory, dbPath.
 *
 * The admin connection target comes from the standard Postgres settings
 * (POSTGRES_URL / POSTGRES_* / DATABASE_URL), exactly like the server.
 */
export async function openDatabase(options = {}) {
  const { skipMigrations = false } = options

  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true })
  }

  const db = createKnexInstance()

  const extractSqlAndParams = (sqlOrBuilder, params = []) => {
    if (sqlOrBuilder && typeof sqlOrBuilder.toSQL === 'function') {
      const compiled = sqlOrBuilder.toSQL()
      return { sql: compiled.sql, params: compiled.bindings || [] }
    }
    return { sql: sqlOrBuilder, params }
  }

  const getRow = async (sqlOrBuilder, params = []) => {
    const { sql, params: normParams } = extractSqlAndParams(sqlOrBuilder, params)
    const result = await db.raw(sql, normParams)
    const rows = getPostgresRows(result)
    return rows[0] || null
  }

  const getAll = async (sqlOrBuilder, params = []) => {
    const { sql, params: normParams } = extractSqlAndParams(sqlOrBuilder, params)
    const result = await db.raw(sql, normParams)
    return getPostgresRows(result)
  }

  const run = async (sqlOrBuilder, params = []) => {
    const { sql, params: normParams } = extractSqlAndParams(sqlOrBuilder, params)
    const result = await db.raw(sql, normParams)
    if (typeof result?.rowCount === 'number') return result.rowCount
    return getPostgresRows(result).length
  }

  const tableExists = async (name) => {
    const res = await getRow(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ?",
      [name],
    )
    return Boolean(res)
  }

  const hasColumn = async (tableName, columnName) => {
    const res = await getAll(
      "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?",
      [tableName],
    )
    return Array.isArray(res) && res.some((col) => col.name === columnName)
  }

  const getSchemaVersion = async () => {
    try {
      const row = await getRow("SELECT value AS user_version FROM meta WHERE key = 'user_version'")
      return Number(row?.user_version || 0)
    } catch {
      return 0
    }
  }

  const setSchemaVersion = async (version) => {
    await run(
      "INSERT INTO meta (key, value) VALUES ('user_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      [String(Number(version) || 0)],
    )
  }

  const getRandomUserColor = () => {
    const index = Math.floor(Math.random() * USER_COLORS.length)
    return USER_COLORS[index]
  }

  const schemaVersionBeforeMigrations = await getSchemaVersion()
  const tablesSet = new Set()
  const columnsSet = new Set()
  try {
    const schemaResult = await db.raw(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
    `)
    for (const row of getPostgresRows(schemaResult)) {
      const tableName = String(row.table_name || '').toLowerCase()
      const columnName = String(row.column_name || '').toLowerCase()
      tablesSet.add(tableName)
      columnsSet.add(`${tableName}.${columnName}`)
    }
  } catch {}

  const migrationPromiseChain = { current: Promise.resolve() }
  const migrationContext = {
    db: {
      run: (sql, params = []) => {
        const operation = migrationPromiseChain.current.then(async () => {
          const result = await run(sql, params)
          updateSchemaSetsFromSql(sql, tablesSet, columnsSet)
          return result
        })
        migrationPromiseChain.current = operation.catch(() => {})
        return operation
      },
      exec: (sql) => {
        const operation = migrationPromiseChain.current.then(async () => {
          const result = await db.raw(sql)
          updateSchemaSetsFromSql(sql, tablesSet, columnsSet)
          return result
        })
        migrationPromiseChain.current = operation.catch(() => {})
        return operation
      },
      // Kept for migration-context compatibility; there is no synchronous
      // statement handle in the Postgres-only layer.
      prepare: () => null,
    },
    getAll: (sql, params = []) => {
      const operation = migrationPromiseChain.current.then(() => getAll(sql, params))
      migrationPromiseChain.current = operation.catch(() => {})
      return operation
    },
    tableExists: (name) => tablesSet.has(String(name || '').toLowerCase()),
    hasColumn: (tableName, columnName) => columnsSet.has(
      `${String(tableName || '').toLowerCase()}.${String(columnName || '').toLowerCase()}`,
    ),
    // Dialect flag for (formerly) dialect-aware migrations — always true.
    isPostgres: true,
    getRandomUserColor,
    setUserColor: getRandomUserColor,
  }

  // Transactional wrapper used by destructive migrations (e.g. 036). The
  // statements must all run on ONE connection — knex .raw() uses the pool and
  // may hand each statement a different client — so the callback receives a
  // context whose db/getAll are bound to trx.
  migrationContext.transaction = (callback) => {
    return db.transaction(async (trx) => {
      const txContext = {
        db: {
          run: (sql, params = []) =>
            trx
              .raw(sql, params)
              .then((res) => {
                updateSchemaSetsFromSql(sql, tablesSet, columnsSet)
                if (typeof res?.rowCount === 'number') return res.rowCount
                const rows = getPostgresRows(res)
                return rows.length
              }),
          exec: (sql) =>
            trx.raw(sql).then((res) => {
              updateSchemaSetsFromSql(sql, tablesSet, columnsSet)
              return res
            }),
          prepare: () => null,
        },
        getAll: (sql, params = []) => trx.raw(sql, params).then(getPostgresRows),
        isPostgres: true,
        tableExists: (name) => tablesSet.has(String(name || '').toLowerCase()),
        hasColumn: (tableName, columnName) =>
          columnsSet.has(
            `${String(tableName || '').toLowerCase()}.${String(columnName || '').toLowerCase()}`,
          ),
        getRandomUserColor,
        setUserColor: getRandomUserColor,
        transaction: (nested) => Promise.resolve(nested(txContext)),
      }
      return callback(txContext)
    })
  }

  if (!skipMigrations) {
    const orderedMigrations = [...migrations].sort((a, b) => a.version - b.version)
    const latestVersion = orderedMigrations.length
      ? Math.max(...orderedMigrations.map((migration) => Number(migration.version) || 0))
      : 0
    for (const migration of orderedMigrations) {
      const currentVersion = await getSchemaVersion()
      if (currentVersion >= migration.version) continue
      await migration.up(migrationContext)
      await migrationPromiseChain.current
      await setSchemaVersion(migration.version)
    }
    // Self-heal: re-apply the idempotent migrations only when a critical
    // table is missing (schema version advanced but tables are gone).
    if (missingCriticalTables(tablesSet).length > 0) {
      for (const migration of orderedMigrations) {
        await migration.up(migrationContext)
        await migrationPromiseChain.current
      }
      if ((await getSchemaVersion()) < latestVersion) {
        await setSchemaVersion(latestVersion)
      }
    }
  }

  const transaction = async (callback) => {
    return db.transaction(async (trx) => callback({
      raw: (sql, params = []) => trx.raw(sql, params),
    }))
  }

  const save = () => {}

  const close = async () => {
    if (typeof db?.destroy === 'function') {
      await db.destroy()
    }
  }

  return {
    db,
    getRow,
    getAll,
    run,
    save,
    transaction,
    close,
    fileExists: false,
    tableExists,
    hasColumn,
    getSchemaVersion,
    setSchemaVersion,
    migrationContext,
  }
}

export function removeStoredFiles(storedNames = []) {
  if (!Array.isArray(storedNames) || storedNames.length === 0) return { removed: 0, missing: 0 }
  let removed = 0
  let missing = 0
  storedNames.forEach((storedName) => {
    const safeName = String(storedName || '').trim()
    if (!safeName) return
    const filePath = path.join(uploadsDir, safeName)
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true })
      removed += 1
    } else {
      missing += 1
    }
  })
  return { removed, missing }
}

export function removeAvatarFiles(fileNames = []) {
  if (!Array.isArray(fileNames) || fileNames.length === 0) return { removed: 0, missing: 0 }
  let removed = 0
  let missing = 0
  fileNames.forEach((name) => {
    const safeName = path.basename(String(name || '').trim())
    if (!safeName) return
    const filePath = path.join(avatarUploadsDir, safeName)
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true })
      removed += 1
    } else {
      missing += 1
    }
  })
  return { removed, missing }
}

export function chunkArray(items = [], size = 500) {
  const chunks = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

/**
 * Single-writer probe: Postgres itself allows many concurrent writers, but
 * ChatDesk's admin tools and the running server must not race each other's
 * migrations and maintenance actions. If a server answers on the configured
 * port, CLI tools either hand the action to it (runAdminActionViaServer) or
 * refuse to run.
 */
export async function detectRunningServer() {
  const port = Number(process.env.PORT || process.env.SERVER_PORT || 5174)
  const timeoutMs = 600
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: 'GET',
      signal: controller.signal,
    })
    return res.ok ? { running: true, port } : { running: false, port }
  } catch (error) {
    const message = String(error?.message || '').toLowerCase()
    if (message.includes('aborted')) {
      return { running: false, port }
    }
    return { running: false, port }
  } finally {
    clearTimeout(timer)
  }
}

export async function runAdminActionViaServer(action, payload = {}) {
  const { running, port } = await detectRunningServer()
  if (!running) return null

  const headers = { 'Content-Type': 'application/json' }
  if (process.env.ADMIN_API_TOKEN) {
    headers['x-chatdesk-admin-token'] = process.env.ADMIN_API_TOKEN
  }

  const res = await fetch(`http://127.0.0.1:${port}/api/admin/db-tools`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, payload }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    throw new Error(data?.error || `Server admin action failed (${res.status}).`)
  }
  return data?.result || data || { ok: true }
}
