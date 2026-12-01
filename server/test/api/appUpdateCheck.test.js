import { describe, test, expect, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { makeApp, makeUserStore } from "../helpers/makeApp.js";

// ─── GET /api/app/update-check (owner-only, server-proxied) ──────────────────
//
// The browser must NEVER talk to api.github.com: the update check runs on
// the server (self-hosting rule — zero third-party browser-facing calls, and
// the instance's IPs are not leaked to GitHub). Only the owner may trigger
// it, mirroring the other privileged app-meta routes.

const OWNER_ID = "11111111-1111-4111-a111-111111111111";
const OPERATOR_ID = "22222222-2222-4222-a222-222222222222";
const USER_ID = "33333333-3333-4333-a333-333333333333";

const makeUsers = () => [
  {
    id: OWNER_ID,
    username: "systemowner",
    nickname: "System Owner",
    password_hash: bcrypt.hashSync("ownerpass", 6),
    role: "owner",
    banned: false,
    status: "online",
    color: "#10b981",
    verified: 1,
  },
  {
    id: OPERATOR_ID,
    username: "deputy",
    nickname: "Deputy Operator",
    password_hash: bcrypt.hashSync("adminpass", 6),
    role: "operator",
    banned: false,
    status: "online",
    color: "#0ea5e9",
    verified: 0,
  },
  {
    id: USER_ID,
    username: "plainuser",
    nickname: "Plain User",
    password_hash: bcrypt.hashSync("userpass", 6),
    role: "user",
    banned: false,
    status: "online",
    color: "#f59e0b",
    verified: 0,
  },
];

function makeHarness({ deps = {}, users = makeUsers() } = {}) {
  const harness = makeApp({ userStore: makeUserStore(users), deps });
  return harness;
}

function sessionCookie(harness, userId) {
  const token = `tok-${userId}`;
  harness.sessionStore.createSession(userId, token);
  return `sid=${token}`;
}

function metaFs(version) {
  return {
    existsSync: () => true,
    readFileSync: (p) => {
      const s = String(p);
      if (s.endsWith("/VERSION")) return `${version}\n`;
      if (s.endsWith("/CHANGELOG.md")) return "# Changelog\n";
      if (s.endsWith("/package.json")) {
        return JSON.stringify({
          repository: { url: "https://github.com/MASolutionExpert/chatdesk" },
        });
      }
      return "";
    },
  };
}

function tagResponse(tags) {
  return {
    ok: true,
    json: () => Promise.resolve(tags.map((name) => ({ name }))),
  };
}

describe("GET /api/app/update-check", () => {
  test("anonymous → 401", async () => {
    const { app } = makeApp({ deps: { fs: metaFs("1.9.0-dev.3") } });
    const res = await request(app).get("/api/app/update-check");
    expect(res.status).toBe(401);
  });

  test("plain user → 403 owner_only", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.3"),
        isUserOwner: (id) => id === OWNER_ID,
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, USER_ID));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("owner_only");
  });

  test("operator → 403 owner_only", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.3"),
        isUserOwner: (id) => id === OWNER_ID,
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OPERATOR_ID));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("owner_only");
  });

  test("owner + newer dev tag → 200 update-available", async () => {
    const versionCheckFetch = vi.fn(() =>
      Promise.resolve(tagResponse(["v1.9.0-dev.3", "v1.9.0-dev.2", "v1.8.0"])),
    );
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.2"),
        isUserOwner: (id) => id === OWNER_ID,
        versionCheckFetch,
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      currentVersion: "1.9.0-dev.2",
      latestVersion: "1.9.0-dev.3",
      latestTag: "v1.9.0-dev.3",
      status: "update-available",
    });
    expect(versionCheckFetch).toHaveBeenCalledOnce();
    // The outbound call must hit the GitHub tags API — from the SERVER.
    expect(String(versionCheckFetch.mock.calls[0][0])).toContain(
      "https://api.github.com/repos/MASolutionExpert/chatdesk/tags",
    );
  });

  test("owner + already-current version → up-to-date", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.3"),
        isUserOwner: (id) => id === OWNER_ID,
        versionCheckFetch: vi.fn(() =>
          Promise.resolve(tagResponse(["v1.9.0-dev.3", "v1.9.0-dev.2"])),
        ),
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("up-to-date");
    expect(res.body.latestVersion).toBe("1.9.0-dev.3");
  });

  test("stable-channel install is never offered a prerelease tag", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0"),
        isUserOwner: (id) => id === OWNER_ID,
        versionCheckFetch: vi.fn(() =>
          Promise.resolve(
            tagResponse(["v1.9.1-dev.1", "v1.9.0", "v1.8.0"]),
          ),
        ),
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("up-to-date");
    expect(res.body.latestVersion).toBe("1.9.0");
  });

  test("GitHub failure → 502 with a clear error", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.3"),
        isUserOwner: (id) => id === OWNER_ID,
        versionCheckFetch: vi.fn(() =>
          Promise.resolve({ ok: false, json: () => Promise.resolve({}) }),
        ),
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(502);
    expect(String(res.body.error)).toMatch(/GitHub responded with/i);
  });

  test("unreachable network → 502, never a crash", async () => {
    const harness = makeHarness({
      deps: {
        fs: metaFs("1.9.0-dev.3"),
        isUserOwner: (id) => id === OWNER_ID,
        versionCheckFetch: vi.fn(() =>
          Promise.reject(new Error("getaddrinfo ENOTFOUND")),
        ),
      },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(502);
    expect(String(res.body.error)).toMatch(/ENOTFOUND|reach the repository/i);
  });

  test("install without a configured repository → 404", async () => {
    const noRepoFs = metaFs("1.9.0-dev.3");
    const originalRead = noRepoFs.readFileSync;
    noRepoFs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith("/package.json")) return "{}";
      return originalRead(p, ...rest);
    };
    const harness = makeHarness({
      deps: { fs: noRepoFs, isUserOwner: (id) => id === OWNER_ID },
    });
    const res = await request(harness.app)
      .get("/api/app/update-check")
      .set("Cookie", sessionCookie(harness, OWNER_ID));
    expect(res.status).toBe(404);
    expect(String(res.body.error)).toMatch(/repository/i);
  });
});
