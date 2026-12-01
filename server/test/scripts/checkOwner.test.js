import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, test, afterAll } from "vitest";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// check-owner CLI — PostgreSQL-only contract: exits 1 when no owner exists in
// the configured PostgreSQL database and exits 0 once one does.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("checkOwner");
afterAll(async () => {
  await dropPgTestDb(__pgDb);
});

const serverDir = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../..",
);

function childEnv(dataDir) {
  return {
    ...process.env,
    DATA_DIR: dataDir,
    POSTGRES_URL: process.env.POSTGRES_URL,
    SERVER_PORT: "0",
  };
}

function runScript(script, dataDir) {
  let status = 0;
  let output = "";
  try {
    output = execFileSync(process.execPath, [script], {
      cwd: serverDir,
      encoding: "utf8",
      timeout: 60000,
      env: childEnv(dataDir),
    });
  } catch (err) {
    status = err.status;
    output = (err?.stdout?.toString?.() || "") + (err?.stderr?.toString?.() || "");
  }
  return { status, output };
}

describe("check-owner CLI", () => {
  test("exits 1 when no owner exists and exits 0 when owner exists", () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "chatdesk-check-owner-"),
    );
    const dataDir = path.join(tempDir, "data");

    try {
      // 1. Should exit with status 1 on a fresh database (no owner)
      const initial = runScript("scripts/check-owner.js", dataDir);
      expect(initial.status).toBe(1);

      // 2. Create an owner user
      const createStatus = (() => {
        try {
          execFileSync(
            process.execPath,
            [
              "scripts/create-user.js",
              "--nickname",
              "Owner Test",
              "--username",
              "owner_test",
              "--password",
              "test-password",
              "--role",
              "owner",
            ],
            {
              cwd: serverDir,
              encoding: "utf8",
              timeout: 60000,
              env: childEnv(dataDir),
            },
          );
          return 0;
        } catch (err) {
          return err.status;
        }
      })();
      expect(createStatus).toBe(0);

      // 3. Should exit with status 0 when owner exists
      const withOwner = runScript("scripts/check-owner.js", dataDir);
      expect(withOwner.status).toBe(0);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
