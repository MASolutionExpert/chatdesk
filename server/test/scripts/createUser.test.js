import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, test, afterAll } from "vitest";
import pg from "pg";
import { setupPgTestDb, dropPgTestDb } from "../helpers/pgTestDb.js";

// ─────────────────────────────────────────────────────────────────────────────
// create-user CLI — PostgreSQL-only contract: the script must create the
// requested user (incl. the owner role) in the configured PostgreSQL database
// through the _db-admin openDatabase() utility.
// ─────────────────────────────────────────────────────────────────────────────

const __pgDb = await setupPgTestDb("createUser");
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
    DATA_DIR: dataDir || path.join(os.tmpdir(), `chatdesk-create-user-${process.pid}`),
    POSTGRES_URL: process.env.POSTGRES_URL,
    DATABASE_URL: process.env.DATABASE_URL, // already scrubbed by the harness
    SERVER_PORT: "0",
  };
}

async function queryRow(sql, params = []) {
  const client = new pg.Client({ connectionString: process.env.POSTGRES_URL });
  await client.connect();
  try {
    const res = await client.query(sql, params);
    return res.rows[0] || null;
  } finally {
    await client.end();
  }
}

describe("create-user CLI", () => {
  test("creates a requested owner role in the PostgreSQL database", async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "chatdesk-create-user-"),
    );
    const dataDir = path.join(tempDir, "data");

    try {
      const output = execFileSync(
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

      expect(output).toContain("User created: id=");

      const row = await queryRow(
        "SELECT username, nickname, role FROM users WHERE username = $1",
        ["owner_test"],
      );
      expect(row).toEqual({
        username: "owner_test",
        nickname: "Owner Test",
        role: "owner",
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
