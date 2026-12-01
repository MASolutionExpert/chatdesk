import { describe, expect, test, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// restore-db.js — PostgreSQL-only restore contract.
//
// ChatDesk is Postgres-only: db:restore restores a pg_dump custom-format
// archive (.dump) via createPostgresMaintenance().restore(). File-level
// replacement of database files (.db) is NOT supported — the admin API
// already returns 409 for PG file-restore, and the CLI must align.
//
// These tests stub lib/postgresMaintenance.js through a module loader so the
// destructive subprocess is never executed, while the real script flow
// (dotenv → config → path resolution → confirm → live-server guard → restore)
// runs unchanged.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("restoreDb");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const scriptsDir = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../scripts",
);
const serverDir = path.resolve(scriptsDir, "..");
const restoreScriptPath = path.join(scriptsDir, "restore-db.js");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Builds a temp module tree: a postgresMaintenance stub that records every
// call to <recordPath> (JSON lines), plus an --experimental-loader that
// redirects the script's import of lib/postgresMaintenance.js to the stub.
function makeMaintenanceStub() {
  const dir = makeTempDir("chatdesk-restore-stub-");
  const recordPath = path.join(dir, "record.jsonl");
  const mockModPath = path.join(dir, "mock-postgres-maintenance.mjs");
  const loaderPath = path.join(dir, "loader.mjs");
  fs.writeFileSync(
    mockModPath,
    `
import fs from "node:fs";
const recordPath = ${JSON.stringify(recordPath)};
const record = (entry) => {
  if (!recordPath) return;
  fs.appendFileSync(recordPath, JSON.stringify(entry) + "\\n");
};
export function isPostgresConfig(config) {
  return config?.client === "postgres";
}
export function resolvePostgresCliConfig(config) {
  record({ kind: "resolveConfig", client: config?.client });
  return { host: "127.0.0.1", port: 5432, user: "postgres", database: "stub" };
}
export function createPostgresMaintenance(opts = {}) {
  record({ kind: "createPostgresMaintenance" });
  return {
    engine: "postgres",
    backupExtension: ".dump",
    async backup(archivePath) {
      record({ kind: "backup", archivePath });
      return archivePath;
    },
    async verifyArchive(archivePath) {
      record({ kind: "verifyArchive", archivePath });
      return archivePath;
    },
    async restore(archivePath) {
      record({ kind: "restore", archivePath });
    },
  };
}
`,
  );
  fs.writeFileSync(
    loaderPath,
    `
const mockUrl = ${JSON.stringify(pathToFileURL(mockModPath).href)};
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (result.url.endsWith("/server/lib/postgresMaintenance.js")) {
    return { url: mockUrl, shortCircuit: true };
  }
  return result;
}
`,
  );
  return { recordPath, loaderPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function readRecord(recordPath) {
  if (!fs.existsSync(recordPath)) return [];
  return fs
    .readFileSync(recordPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function runRestoreScript({ args, env = {}, loaderPath = null, preloadPath = null }) {
  const nodeArgs = [];
  if (loaderPath) nodeArgs.push("--experimental-loader", loaderPath);
  nodeArgs.push(restoreScriptPath, ...args);
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, nodeArgs, {
      encoding: "utf8",
      cwd: serverDir,
      timeout: 30000,
      env: {
        ...process.env,
        PORT: "9", // nothing listens here → detectRunningServer: not running
        ...(preloadPath ? { NODE_OPTIONS: `--require ${preloadPath}` } : {}),
        ...env,
      },
    });
  } catch (error) {
    exitCode = error?.status ?? 1;
    stderr = error?.stderr?.toString?.() || "";
    stdout = error?.stdout?.toString?.() || "";
  }
  return { stdout, stderr, exitCode };
}

describe("restore-db.js (Postgres-only)", () => {
  test("loads dotenv configuration like the other db:* scripts", () => {
    const source = fs.readFileSync(restoreScriptPath, "utf8");
    expect(source).toMatch(/import dotenv from ["']dotenv["']/);
    expect(source).toMatch(/dotenv\.config\(/);
  });

  test("restores a .dump archive through createPostgresMaintenance().restore()", () => {
    const tempRoot = makeTempDir("chatdesk-restore-pg-");
    const dataDir = path.join(tempRoot, "data");
    const backupDir = path.join(dataDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const backupFile = path.join(backupDir, "chatdesk-backup-x.dump");
    fs.writeFileSync(backupFile, "PG_CUSTOM_ARCHIVE_BYTES");

    const stub = makeMaintenanceStub();
    try {
      const { stdout, exitCode } = runRestoreScript({
        args: ["-y", "--file", backupFile],
        env: {
          DATA_DIR: dataDir,
          POSTGRES_URL: process.env.POSTGRES_URL || process.env.TEST_POSTGRES_URL,
        },
        loaderPath: stub.loaderPath,
      });

      expect(exitCode).toBe(0);
      expect(stdout).toMatch(/PostgreSQL active — restoring native archive/);
      expect(stdout).toMatch(/Database restored from:/);

      const entries = readRecord(stub.recordPath);
      expect(entries.some((e) => e.kind === "createPostgresMaintenance")).toBe(true);
      const restore = entries.find((e) => e.kind === "restore");
      expect(restore).toBeTruthy();
      expect(restore.archivePath).toBe(backupFile);
    } finally {
      stub.cleanup();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("resolves a relative --file against data/backups", () => {
    const tempRoot = makeTempDir("chatdesk-restore-rel-");
    const dataDir = path.join(tempRoot, "data");
    const backupDir = path.join(dataDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const backupFile = path.join(backupDir, "chatdesk-backup-rel.dump");
    fs.writeFileSync(backupFile, "PG_ARCHIVE");

    const stub = makeMaintenanceStub();
    try {
      const { exitCode } = runRestoreScript({
        args: ["-y", "--file", "chatdesk-backup-rel.dump"],
        env: {
          DATA_DIR: dataDir,
          POSTGRES_URL: process.env.POSTGRES_URL || process.env.TEST_POSTGRES_URL,
        },
        loaderPath: stub.loaderPath,
      });

      expect(exitCode).toBe(0);
      const restore = readRecord(stub.recordPath).find((e) => e.kind === "restore");
      expect(restore.archivePath).toBe(backupFile);
    } finally {
      stub.cleanup();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("rejects a .db file — file-level restore is not supported on PostgreSQL", () => {
    const tempRoot = makeTempDir("chatdesk-restore-dbfile-");
    const backupFile = path.join(tempRoot, "backup.db");
    fs.writeFileSync(backupFile, "DB_CONTENT");

    let stderr = "";
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [restoreScriptPath, "-y", "--file", backupFile],
        {
          encoding: "utf8",
          cwd: serverDir,
          timeout: 30000,
          env: { ...process.env, PORT: "9" },
        },
      );
    } catch (error) {
      exitCode = error?.status ?? 1;
      stderr = error?.stderr?.toString?.() || "";
    }

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/Backup file not found or is not a \.dump file/);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("reports permission denied instead of file not found when the archive is unreadable", () => {
    const tempRoot = makeTempDir("chatdesk-restore-perm-");
    const backupFile = path.join(tempRoot, "unreadable.dump");
    fs.writeFileSync(backupFile, "SECRET_DUMP");
    fs.chmodSync(backupFile, 0);

    let stderr = "";
    try {
      execFileSync(
        process.execPath,
        [restoreScriptPath, "-y", "--file", backupFile],
        {
          encoding: "utf8",
          cwd: serverDir,
          timeout: 30000,
          env: { ...process.env, PORT: "9" },
        },
      );
    } catch (error) {
      stderr = error?.stderr?.toString?.() || "";
    } finally {
      fs.chmodSync(backupFile, 0o600);
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    expect(stderr).toMatch(/Permission denied accessing backup file/);
    expect(stderr).not.toMatch(/Backup file not found or is not a \.dump file/);
  });

  test("surfaces a real pg_restore failure without stubs (tool wiring intact)", () => {
    const tempRoot = makeTempDir("chatdesk-restore-real-");
    const backupFile = path.join(tempRoot, "chatdesk-backup-real.dump");
    fs.writeFileSync(backupFile, "GARBAGE_NOT_AN_ARCHIVE");

    let stderr = "";
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [restoreScriptPath, "-y", "--file", backupFile],
        {
          encoding: "utf8",
          cwd: serverDir,
          timeout: 30000,
          env: {
            ...process.env,
            PORT: "9",
            POSTGRES_URL: process.env.POSTGRES_URL || process.env.TEST_POSTGRES_URL,
          },
        },
      );
    } catch (error) {
      exitCode = error?.status ?? 1;
      stderr = error?.stderr?.toString?.() || "";
    }

    // pg_restore is unavailable in this sandbox → the failure must come from
    // the PostgreSQL restore path (either pg_restore ENOENT or a real
    // pg_restore archive error), NOT from any sqlite-era branch.
    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/PostgreSQL restore failed/);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
