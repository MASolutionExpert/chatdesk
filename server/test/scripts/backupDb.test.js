import { describe, expect, test, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// backup-db.js — PostgreSQL-only backup contract.
//
// Backups are native pg_dump custom-format archives (.dump) written under
// data/backups/ via createPostgresMaintenance().backup(). The old SQLite
// online-backup/copy paths (backupSqliteFile, wal_checkpoint fallback) are
// gone — pinned here:
//   1. the script imports dotenv like every other db:* script;
//   2. running it produces a .dump archive (never a .db file);
//   3. the backup is handed to createPostgresMaintenance().backup();
//   4. a missing pg_dump surfaces a clear, actionable error.
// The destructive-ish subprocess is stubbed through a module loader so the
// real script flow (dotenv → config → path → backup) runs unchanged.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("backupDb");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const scriptsDir = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../scripts",
);
const serverDir = path.resolve(scriptsDir, "..");
const projectRootDir = path.resolve(serverDir, "..");
const backupScriptPath = path.join(scriptsDir, "backup-db.js");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMaintenanceStub() {
  const dir = makeTempDir("chatdesk-backup-stub-");
  const recordPath = path.join(dir, "record.jsonl");
  const mockModPath = path.join(dir, "mock-postgres-maintenance.mjs");
  const loaderPath = path.join(dir, "loader.mjs");
  fs.writeFileSync(
    mockModPath,
    `
import fs from "node:fs";
const recordPath = ${JSON.stringify(recordPath)};
const record = (entry) => fs.appendFileSync(recordPath, JSON.stringify(entry) + "\\n");
export function isPostgresConfig(config) { return config?.client === "postgres"; }
export function resolvePostgresCliConfig(config) {
  record({ kind: "resolveConfig", client: config?.client });
  return { host: "127.0.0.1", port: 5432, user: "postgres", database: "stub" };
}
export function createPostgresMaintenance() {
  record({ kind: "createPostgresMaintenance" });
  return {
    engine: "postgres",
    backupExtension: ".dump",
    async backup(archivePath) {
      record({ kind: "backup", archivePath });
      fs.writeFileSync(archivePath, "PG_CUSTOM_ARCHIVE_BYTES");
      return archivePath;
    },
    async restore(archivePath) { record({ kind: "restore", archivePath }); },
    async verifyArchive(archivePath) { record({ kind: "verifyArchive", archivePath }); return archivePath; },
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
  return {
    recordPath,
    loaderPath,
    readRecord: () =>
      fs.existsSync(recordPath)
        ? fs
            .readFileSync(recordPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function runBackupScript({ env = {}, loaderPath = null } = {}) {
  const nodeArgs = [];
  if (loaderPath) nodeArgs.push("--experimental-loader", loaderPath);
  nodeArgs.push(backupScriptPath);
  let stdout = "";
  let stderr = "";
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, nodeArgs, {
      encoding: "utf8",
      cwd: serverDir,
      timeout: 30000,
      env: { ...process.env, ...env },
    });
  } catch (error) {
    exitCode = error?.status ?? 1;
    stderr = error?.stderr?.toString?.() || "";
    stdout = error?.stdout?.toString?.() || "";
  }
  return { stdout, stderr, exitCode };
}

describe("backup-db.js (Postgres-only)", () => {
  test("loads dotenv configuration like the other db:* scripts", () => {
    // backup-db.js must call dotenv.config() for projectRootDir/.env and
    // serverDir/.env, the same pattern used by _db-admin.js, db.js, index.js
    // and restore-db.js (via _db-admin.js) — connection settings set only in
    // a .env file must be visible to readDbConfig().
    const source = fs.readFileSync(backupScriptPath, "utf8");
    expect(source).toMatch(/import dotenv from ["']dotenv["']/);
    expect(source).toMatch(/dotenv\.config\(/);
    // The sqlite backup machinery must be gone.
    expect(source).not.toMatch(/better-sqlite3|backupSqliteFile|wal_checkpoint/);
    expect(source).toMatch(/createPostgresMaintenance/);
  });

  test("writes a native .dump archive under data/backups and never a .db file", () => {
    const tempRoot = makeTempDir("chatdesk-backup-run-");
    const dataDir = path.join(tempRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const stub = makeMaintenanceStub();
    try {
      const { stdout, exitCode } = runBackupScript({
        env: { DATA_DIR: dataDir },
        loaderPath: stub.loaderPath,
      });

      expect(exitCode).toBe(0);
      expect(stdout).toMatch(/PostgreSQL backup created:/);

      const backup = stub.readRecord().find((e) => e.kind === "backup");
      expect(backup).toBeTruthy();
      const backupPath = backup.archivePath;
      expect(backupPath.startsWith(path.join(dataDir, "backups"))).toBe(true);
      expect(backupPath.endsWith(".dump")).toBe(true);
      expect(fs.existsSync(backupPath)).toBe(true);

      // No sqlite-era artifacts anywhere in the data dir.
      const allFiles = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else allFiles.push(full);
        }
      };
      walk(dataDir);
      expect(allFiles.some((f) => f.endsWith(".db"))).toBe(false);
    } finally {
      stub.cleanup();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("a missing pg_dump surfaces a clear, actionable error (real wiring)", () => {
    const tempRoot = makeTempDir("chatdesk-backup-real-");
    const dataDir = path.join(tempRoot, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // Force a missing pg_dump instead of ASSUMING the sandbox lacks one:
    // this environment (and the ubuntu-latest CI runner after the postgres
    // service landed) HAS pg_dump on PATH, and the test used to fail there
    // with a successful backup instead of the intended error. A fake
    // "bin" dir with a deliberately failing pg_dump exercises the real
    // maintenance layer deterministically.
    const fakeBin = path.join(tempRoot, "bin");
    fs.mkdirSync(fakeBin, { recursive: true });
    const fakeDump = path.join(fakeBin, "pg_dump");
    fs.writeFileSync(fakeDump, "#!/bin/sh\necho 'simulated missing pg_dump' >&2\nexit 127\n");
    fs.chmodSync(fakeDump, 0o755);

    const { stderr, exitCode } = runBackupScript({
      env: {
        DATA_DIR: dataDir,
        POSTGRES_URL: process.env.POSTGRES_URL || process.env.TEST_POSTGRES_URL,
        PATH: `${fakeBin}:${path.sep}nonexistent-pg-dir`,
      },
    });

    // The failure must come from the PostgreSQL maintenance layer, never
    // from a sqlite fallback.
    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/pg_dump/);

    const backupDir = path.join(dataDir, "backups");
    const files = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    expect(files.some((f) => f.endsWith(".db"))).toBe(false);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("readDbConfig is always PostgreSQL", () => {
    const script = `
      import path from "node:path";
      const { readDbConfig } = await import(${JSON.stringify(path.join(serverDir, "settings", "env.js"))});
      process.stdout.write(JSON.stringify(readDbConfig()));
    `;
    const result = JSON.parse(
      execFileSync(
        process.execPath,
        ["--input-type=module", "--eval", script],
        {
          encoding: "utf8",
          env: { ...process.env },
        },
      ),
    );
    expect(result.client).toBe("postgres");
  });
});
