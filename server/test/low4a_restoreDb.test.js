// Stage 4 (LOW) security fixes — Task 4-a restore-db test (Postgres-only):
//   8. The restore path must refuse to touch the database while a ChatDesk
//      server is answering on the configured port (single-writer guard).
//
// Implementation notes:
//   - The "server is running" case is simulated by a small preload module
//     that patches global.fetch inside the child process to answer
//     GET /api/health with 200 (deterministic, no real networking).
//   - lib/postgresMaintenance.js is stubbed via an --experimental-loader so
//     the test can observe that restore() is (or is not) invoked.

import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { setupPgTestDb, dropPgTestDb } from "./helpers/pgTestDb.js";

const __pgDb = await setupPgTestDb("low4a_restoreDb");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const scriptsDir = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../scripts",
);
const serverDir = path.resolve(scriptsDir, "..");
const restoreScriptPath = path.join(scriptsDir, "restore-db.js");

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-restore-low4a-"));

// Preload injected into the child: any fetch is answered like a live
// ChatDesk health endpoint.
const PRELOAD_PATH = path.join(workDir, "fake-health.cjs");
fs.writeFileSync(
  PRELOAD_PATH,
  `
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const u = String(url);
  if (u.includes("/api/health")) {
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  }
  return realFetch(url, options);
};
`,
);

// postgresMaintenance stub recording every call (same pattern as
// test/scripts/restoreDb.test.js).
const stubDir = path.join(workDir, "stub");
fs.mkdirSync(stubDir, { recursive: true });
const RECORD_PATH = path.join(stubDir, "record.jsonl");
fs.writeFileSync(
  path.join(stubDir, "mock-postgres-maintenance.mjs"),
  `
import fs from "node:fs";
const recordPath = ${JSON.stringify(RECORD_PATH)};
const record = (entry) => fs.appendFileSync(recordPath, JSON.stringify(entry) + "\\n");
export function isPostgresConfig(config) { return config?.client === "postgres"; }
export function resolvePostgresCliConfig(config) {
  record({ kind: "resolveConfig" });
  return { host: "127.0.0.1", port: 5432, user: "postgres", database: "stub" };
}
export function createPostgresMaintenance() {
  record({ kind: "createPostgresMaintenance" });
  return {
    async restore(archivePath) { record({ kind: "restore", archivePath }); },
    async backup(archivePath) { record({ kind: "backup", archivePath }); return archivePath; },
    async verifyArchive(archivePath) { record({ kind: "verifyArchive", archivePath }); return archivePath; },
  };
}
`,
);
const LOADER_PATH = path.join(stubDir, "loader.mjs");
fs.writeFileSync(
  LOADER_PATH,
  `
const mockUrl = ${JSON.stringify(pathToFileURL(path.join(stubDir, "mock-postgres-maintenance.mjs")).href)};
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (result.url.endsWith("/server/lib/postgresMaintenance.js")) {
    return { url: mockUrl, shortCircuit: true };
  }
  return result;
}
`,
);

function readRecord() {
  if (!fs.existsSync(RECORD_PATH)) return [];
  return fs
    .readFileSync(RECORD_PATH, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function resetRecord() {
  try { fs.rmSync(RECORD_PATH, { force: true }); } catch {}
}

function runRestore({ backupFile, dataDir, preload }) {
  const nodeArgs = ["--experimental-loader", LOADER_PATH, restoreScriptPath, "-y", "--file", backupFile];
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
        DATA_DIR: dataDir,
        POSTGRES_URL: process.env.POSTGRES_URL || process.env.TEST_POSTGRES_URL,
        PORT: "59999", // any port — the preload (when set) answers the probe
        ...(preload ? { NODE_OPTIONS: `--require ${PRELOAD_PATH}` } : {}),
      },
    });
  } catch (error) {
    exitCode = error?.status ?? 1;
    stderr = error?.stderr?.toString?.() || "";
    stdout = error?.stdout?.toString?.() || "";
  }
  return { stdout, stderr, exitCode };
}

describe("restore-db.js live-server guard (low4a, Postgres-only)", () => {
  test("aborts before restoring when the server is running on the configured port", () => {
    resetRecord();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-restore-live-"));
    const dataDir = path.join(tempRoot, "data");
    const backupDir = path.join(dataDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });

    const backupFile = path.join(backupDir, "chatdesk-backup-live.dump");
    fs.writeFileSync(backupFile, "PG_ARCHIVE");

    const { stderr, exitCode } = runRestore({
      backupFile,
      dataDir,
      preload: true,
    });

    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/Stop ChatDesk on port 59999/);

    // The destructive action must never have been handed to pg_restore.
    expect(readRecord().some((e) => e.kind === "restore")).toBe(false);
    // The archive is untouched.
    expect(fs.readFileSync(backupFile, "utf8")).toBe("PG_ARCHIVE");

    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test("proceeds with the PostgreSQL restore when no server is running on the port", () => {
    resetRecord();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chatdesk-restore-idle-"));
    const dataDir = path.join(tempRoot, "data");
    const backupDir = path.join(dataDir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });

    const backupFile = path.join(backupDir, "chatdesk-backup-idle.dump");
    fs.writeFileSync(backupFile, "PG_ARCHIVE");

    // No preload → the health probe on port 59999 fails fast → not running.
    const { exitCode, stderr } = runRestore({
      backupFile,
      dataDir,
      preload: false,
    });

    expect(exitCode).toBe(0);
    expect(stderr).not.toMatch(/Stop ChatDesk/);
    const restore = readRecord().find((e) => e.kind === "restore");
    expect(restore).toBeTruthy();
    expect(restore.archivePath).toBe(backupFile);

    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
});
