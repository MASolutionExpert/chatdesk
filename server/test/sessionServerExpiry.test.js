import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import pg from "pg";
import { setupPgTestDb, dropPgTestDb } from "./helpers/pgTestDb.js";

// ─── F2: server-side session expiry ───────────────────────────────────────────
//
// The session cookie carries Max-Age=14d, but nothing rejected or pruned
// sessions on the server, so a leaked token worked forever. index.js now:
//   * rejects (and deletes) sessions whose last_seen/created_at is older
//     than the TTL (SESSION_TTL_DAYS, default 14 — matches the cookie);
//   * prunes such rows on a fixed interval (unref'd, so tests never hang).
//
// These behaviors live in server/index.js (db.js is out of scope), so this
// test boots the real server against throw-away Postgres test databases and
// pins the HTTP-visible behavior end to end.

const serverDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const BOOT_TIMEOUT_MS = 60_000;

// Two fresh Postgres databases: one per booted server instance (the TTL is
// read once at boot, so the second test needs its own server + database).
const __pgDb1 = await setupPgTestDb("sessExpiry1");
const env1 = { ...process.env };
const __pgDb2 = await setupPgTestDb("sessExpiry2");
const env2 = { ...process.env };

afterAll(async () => {
  await dropPgTestDb(__pgDb1);
  await dropPgTestDb(__pgDb2);
});

let child = null;
let child2 = null;
const dataDirs = [];

function bootServer(env, label) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `chatdesk-expiry-${label}-`));
  dataDirs.push(dataDir);
  const port = 20000 + Math.floor(Math.random() * 15000);

  const proc = spawn(process.execPath, ["index.js"], {
    cwd: serverDir,
    env: {
      ...env,
      SERVER_PORT: String(port),
      BIND_ADDRESS: "127.0.0.1",
      DATA_DIR: dataDir,
      DB_CLIENT: "postgres",
      POSTGRES_URL: env.POSTGRES_URL,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (d) => (stdout += d.toString()));
  proc.stderr.on("data", (d) => (stderr += d.toString()));

  return { proc, port, promise:
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`boot timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`)),
        BOOT_TIMEOUT_MS,
      );
      proc.stdout.on("data", (d) => {
        if (stdout.includes("ChatDesk server running")) {
          clearTimeout(timer);
          resolve();
        }
      });
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`server exited early code=${code} signal=${signal}\nstderr:\n${stderr}`));
      });
    }),
  };
}

const isoToSqlite = (ms) =>
  new Date(ms).toISOString().slice(0, 19).replace("T", " ");

async function getMe(port, token) {
  const res = await fetch(`http://127.0.0.1:${port}/api/me`, {
    headers: { cookie: `sid=${token}` },
  });
  return res.status;
}

// Postgres mode: session-row lookups/inserts go through node-pg against the
// booted server's own test database (sessions.created_at/last_seen are TEXT
// columns carrying 'YYYY-MM-DD HH:MM:SS' stamps).
async function withDb(env, fn) {
  const client = new pg.Client({ connectionString: env.POSTGRES_URL });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function insertUserWithSessions(env, userId, username, sessions) {
  await withDb(env, async (db) => {
    await db.query(
      "INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)",
      [userId, username, "not-a-real-hash"],
    );
    for (const [token, stamp] of sessions) {
      await db.query(
        "INSERT INTO sessions (user_id, token, created_at, last_seen) VALUES ($1, $2, $3, $4)",
        [userId, token, stamp, stamp],
      );
    }
  });
}

async function sessionRowExists(env, token) {
  return withDb(env, async (db) => {
    const res = await db.query("SELECT token FROM sessions WHERE token = $1", [token]);
    return res.rows.length > 0;
  });
}

afterAll(() => {
  for (const proc of [child, child2]) {
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
  }
  for (const dir of dataDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe("server-side session expiry (F2)", () => {
  test(
    "an expired session is rejected (401), its row deleted; a fresh session still works",
    { timeout: 120_000 },
    async () => {
      const boot = bootServer(env1, "ttl-default");
      child = boot.proc;
      await boot.promise;

      const userId = "expiry-user-1";
      const expiredToken = "expired-session-token";
      const freshToken = "fresh-session-token";
      const now = Date.now();
      const twentyDaysAgo = isoToSqlite(now - 20 * 24 * 60 * 60 * 1000);
      const nowStamp = isoToSqlite(now);

      await insertUserWithSessions(env1, userId, "expirytester", [
        [expiredToken, twentyDaysAgo],
        [freshToken, nowStamp],
      ]);

      // Fresh session: /api/me works.
      expect(await getMe(boot.port, freshToken)).toBe(200);
      expect(await sessionRowExists(env1, freshToken)).toBe(true);

      // Expired session (last_seen 20 days ago > 14-day TTL): rejected AND
      // the row is deleted server-side.
      expect(await getMe(boot.port, expiredToken)).toBe(401);
      expect(await sessionRowExists(env1, expiredToken)).toBe(false);

      // The fresh session is untouched by the expired one's rejection.
      expect(await getMe(boot.port, freshToken)).toBe(200);
    },
  );

  test("SESSION_TTL_DAYS is env-overridable (1-day TTL rejects a 2-day-old session)", { timeout: 120_000 }, async () => {
    // Boots a second instance on another port with its own database — the
    // TTL is read once at boot.
    const boot2 = bootServer({ ...env2, SESSION_TTL_DAYS: "1" }, "ttl-1d");
    child2 = boot2.proc;

    let stderr2 = "";
    boot2.proc.stderr.on("data", (d) => (stderr2 += d.toString()));

    await boot2.promise;

    const userId = "expiry-user-2";
    const oldToken = "two-day-old-session-token";
    const twoDaysAgo = isoToSqlite(Date.now() - 2 * 24 * 60 * 60 * 1000);

    await insertUserWithSessions(env2, userId, "expirytester2", [
      [oldToken, twoDaysAgo],
    ]);

    const res = await fetch(`http://127.0.0.1:${boot2.port}/api/me`, {
      headers: { cookie: `sid=${oldToken}` },
    });
    expect(res.status).toBe(401);
  });
});
