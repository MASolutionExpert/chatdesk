import { describe, test, expect } from "vitest";
import request from "supertest";
import { makeApp, makeSessionStore } from "../helpers/makeApp.js";
import v8 from "node:v8";

// The dashboard's app-memory gauge used to divide heapUsed by heapTotal —
// but V8's GC keeps live usage NEAR the allocated heap by design, so a
// perfectly healthy process read 85-95% "red" forever. The endpoint must
// expose the real ceiling (v8 heap_size_limit) so the gauge measures
// heapUsed/heapLimit.
describe("GET /api/admin/system — memory metrics", () => {
  test("exposes the V8 heap limit as the app-memory ceiling", async () => {
    const admin = {
      id: "a0000000-0000-4000-8000-000000000001",
      username: "admin",
      nickname: "Admin",
      role: "admin",
    };
    const sessionStore = makeSessionStore();
    sessionStore.createSession(admin.id, "admin-session");
    const { app } = makeApp({
      sessionStore,
      userStore: {
        findUserById: async (id) => (id === admin.id ? admin : null),
      },
      deps: { isUserOwner: (userId) => userId === admin.id },
    });

    const res = await request(app)
      .get("/api/admin/system")
      .set("Cookie", "sid=admin-session");
    expect(res.status).toBe(200);

    const memory = res.body.memory;
    expect(memory).toBeTruthy();
    expect(Number(memory.heapLimit)).toBeGreaterThan(0);
    expect(Number(memory.heapLimit)).toBeGreaterThanOrEqual(
      Number(memory.heapTotal),
    );
    expect(memory.heapLimit).toBe(v8.getHeapStatistics().heap_size_limit);
    // A healthy process sits far below its real limit.
    const pct = (memory.heapUsed / memory.heapLimit) * 100;
    expect(pct).toBeLessThan(50);
  });
});

const BASE_ENV_NODE_OPTIONS = process.env.NODE_OPTIONS;

// The installer (systemd ExecStart) or NODE_OPTIONS must be able to raise the
// heap above Node's ~half-of-RAM default. The endpoint tells the dashboard
// which situation is live via memory.heapLimitSource so the gauge can label
// a Node-default ceiling as such.
describe("GET /api/admin/system — heapLimitSource", () => {
  const makeAdminApp = async () => {
    const admin = {
      id: "a0000000-0000-4000-8000-000000000001",
      username: "admin",
      nickname: "Admin",
      role: "admin",
    };
    const sessionStore = makeSessionStore();
    sessionStore.createSession(admin.id, "admin-session");
    const { app } = makeApp({
      sessionStore,
      userStore: {
        findUserById: async (id) => (id === admin.id ? admin : null),
      },
      deps: { isUserOwner: (userId) => userId === admin.id },
    });
    return app;
  };

  test("reports node-default when no --max-old-space-size is in effect", async () => {
    delete process.env.NODE_OPTIONS;
    const app = await makeAdminApp();
    const res = await request(app)
      .get("/api/admin/system")
      .set("Cookie", "sid=admin-session");
    expect(res.status).toBe(200);
    expect(res.body.memory.heapLimitSource).toBe("node-default");
  });

  test("reports configured when NODE_OPTIONS carries --max-old-space-size", async () => {
    process.env.NODE_OPTIONS = "--max-old-space-size=3500";
    const app = await makeAdminApp();
    const res = await request(app)
      .get("/api/admin/system")
      .set("Cookie", "sid=admin-session");
    expect(res.status).toBe(200);
    expect(res.body.memory.heapLimitSource).toBe("configured");
    // The reported ceiling itself stays the real V8 limit of THIS process
    // (the flag only applies to freshly started processes) — the source flag
    // is what the dashboard keys on.
    expect(Number(res.body.memory.heapLimit)).toBeGreaterThan(0);
  });

  test("reports configured when execArgv carries --max-old-space-size", async () => {
    delete process.env.NODE_OPTIONS;
    const originalExecArgv = process.execArgv;
    Object.defineProperty(process, "execArgv", {
      value: ["--max-old-space-size=4096"],
      configurable: true,
    });
    try {
      const app = await makeAdminApp();
      const res = await request(app)
        .get("/api/admin/system")
        .set("Cookie", "sid=admin-session");
      expect(res.status).toBe(200);
      expect(res.body.memory.heapLimitSource).toBe("configured");
    } finally {
      Object.defineProperty(process, "execArgv", {
        value: originalExecArgv,
        configurable: true,
      });
    }
  });

  test("restores NODE_OPTIONS after the suite", () => {
    if (BASE_ENV_NODE_OPTIONS === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = BASE_ENV_NODE_OPTIONS;
    }
    expect(true).toBe(true);
  });
});
