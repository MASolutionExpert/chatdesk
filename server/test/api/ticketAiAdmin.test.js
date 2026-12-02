import { describe, test, expect, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { makeApp, makeUserStore, makeSessionStore } from "../helpers/makeApp.js";

// ─────────────────────────────────────────────────────────────────────────────
// Ticket AI admin routes (/api/admin/ticket-ai*):
//   * configuration GET/PUT round-trip through a stub service;
//   * knowledge management: QA pair, file ingestion (multer memory storage),
//     delete one / clear all, list;
//   * the pipeline dry-run endpoint;
//   * the owner gate: /api/admin/* is panel-owner territory — non-owners
//     never reach the handlers.
// ─────────────────────────────────────────────────────────────────────────────

const ownerId = "a0000000-0000-4000-8000-000000000001";
const userId = "b0000000-0000-4000-8000-000000000002";

function createTestApp(serviceOverrides = {}) {
  const ticketAiService = {
    loadConfig: vi.fn(async () => ({
      enabled: true,
      welcomeMessage: "سلام!",
      maxAiMessages: 5,
      apiBaseUrl: "https://llm.example/v1",
      apiKey: "sk-secret",
      chatModel: "m",
      embeddingModel: "e",
      similarityThreshold: 0.3,
      contextRows: 4,
      systemPrompt: "",
    })),
    saveConfig: vi.fn(async (patch) => ({
      enabled: false,
      welcomeMessage: "w",
      maxAiMessages: 3,
      apiBaseUrl: "u",
      apiKey: "k",
      chatModel: "m",
      embeddingModel: "e",
      similarityThreshold: 0.2,
      contextRows: 2,
      systemPrompt: "",
      ...patch,
    })),
    maskConfig: vi.fn((cfg) => ({
      ...cfg,
      apiKey: "",
      hasApiKey: Boolean(cfg.apiKey),
      apiKeyHint: cfg.apiKey ? `••••${cfg.apiKey.slice(-4)}` : "",
      providerReady: true,
    })),
    knowledgeStats: vi.fn(async () => ({ qaCount: 2, docCount: 3, dimensions: 1536 })),
    listKnowledge: vi.fn(async () => [
      {
        id: "11111111-1111-4111-8111-111111111111",
        kind: "qa",
        question: "Q?",
        answerPreview: "A",
        title: null,
        contentPreview: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    ]),
    ingestQaPair: vi.fn(async ({ question, answer }) => {
      if (!question || !answer) {
        const e = new Error("Both question and answer are required.");
        e.status = 400;
        throw e;
      }
      return { id: "22222222-2222-4222-8222-222222222222", dimensions: 1536 };
    }),
    ingestFile: vi.fn(async () => ({ inserted: 4, kind: "qa", dimensions: 1536, truncated: false })),
    deleteKnowledge: vi.fn(async () => true),
    clearKnowledge: vi.fn(async () => {}),
    getKnowledgeItem: vi.fn(async (id) => ({
      id,
      kind: "qa",
      question: "Q?",
      answer: "A",
      title: null,
      content: null,
      chunkIndex: null,
      embedder: "builtin",
      createdAt: "2026-01-01T00:00:00Z",
    })),
    updateKnowledgeItem: vi.fn(async (id, patch) => ({
      id,
      kind: "qa",
      question: patch.question ?? "Q?",
      answer: patch.answer ?? "A",
      title: null,
      content: null,
      chunkIndex: null,
      embedder: "builtin",
      createdAt: "2026-01-01T00:00:00Z",
    })),
    rebuildEmbeddings: vi.fn(async () => ({ updated: 5, embedder: "builtin" })),
    testProvider: vi.fn(async () => ({
      checks: [
        { id: "connection", ok: true, detail: "Reachable", latencyMs: 3 },
        { id: "chat_model", ok: true, detail: "pong", latencyMs: 9 },
        { id: "embedding_model", ok: true, detail: "built-in", latencyMs: 0, skipped: true },
      ],
      allOk: true,
    })),
    dryRun: vi.fn(async ({}) => ({ escalated: false, reply: "ok", sources: [], latencyMs: 12, reason: "answered" })),
    recentAiTurns: vi.fn(async (limit) => [
      {
        at: "2026-01-01T00:00:00Z",
        chatId: "chat-1",
        kind: "customer_message",
        handled: true,
        reason: "answered",
        tier: "threshold",
        contextHits: 2,
        latencyMs: 840,
      },
    ]),
    ...serviceOverrides,
  };

  const sessionStore = makeSessionStore();
  sessionStore.createSession(ownerId, "owner-session");
  sessionStore.createSession(userId, "user-session");

  const { app } = makeApp({
    sessionStore,
    userStore: makeUserStore([
      {
        id: ownerId,
        username: "admin",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Admin",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "owner",
        banned: false,
      },
      {
        id: userId,
        username: "alice",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Alice",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "user",
        banned: false,
      },
    ]),
    deps: {
      isUserOwner: (id) => id === ownerId,
      ticketAiService,
    },
  });
  return { app, ticketAiService };
}

describe("GET /api/admin/ticket-ai", () => {
  test("returns the masked config + knowledge stats", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .get("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session");
    expect(res.status).toBe(200);
    expect(res.body.config.apiKey).toBe("");
    expect(res.body.config.hasApiKey).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain("sk-secret");
    expect(res.body.stats).toEqual({ qaCount: 2, docCount: 3, dimensions: 1536 });
    expect(ticketAiService.loadConfig).toHaveBeenCalled();
  });

  test("is owner-gated (401 unauthenticated, 403 non-owner)", async () => {
    const { app } = createTestApp();
    const anon = await request(app).get("/api/admin/ticket-ai");
    expect([401, 403]).toContain(anon.status);

    const nonOwner = await request(app)
      .get("/api/admin/ticket-ai")
      .set("Cookie", "sid=user-session");
    expect([401, 403]).toContain(nonOwner.status);
  });
});

describe("PUT /api/admin/ticket-ai", () => {
  test("saves editable fields and never overwrites the key unless present", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session")
      .send({ enabled: false, maxAiMessages: 3 });
    expect(res.status).toBe(200);
    expect(ticketAiService.saveConfig).toHaveBeenCalledWith({
      enabled: false,
      maxAiMessages: 3,
    });
    expect(res.body.config.maxAiMessages).toBe(3);
  });

  test("clearing the key passes an explicit empty string", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session")
      .send({ apiKey: "" });
    expect(res.status).toBe(200);
    expect(ticketAiService.saveConfig).toHaveBeenCalledWith({ apiKey: "" });
  });

  test("accepts small-talk/miss fields but DROPS the removed grounding-mode key (2.0.0-dev.9)", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session")
      .send({
        groundingMode: "balanced",
        embeddingMethod: "provider",
        embeddingModel: "text-embedding-3-small",
        smallTalkEnabled: false,
        kbMissMessage: "این سؤال در منابع دانش من نیست.",
      });
    expect(res.status).toBe(200);
    expect(ticketAiService.saveConfig).toHaveBeenCalledWith({
      smallTalkEnabled: false,
      kbMissMessage: "این سؤال در منابع دانش من نیست.",
    });
  });

  test("accepts the daily AI reply cap (dev.8)", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session")
      .send({ dailyAiLimit: 25 });
    expect(res.status).toBe(200);
    expect(ticketAiService.saveConfig).toHaveBeenCalledWith({ dailyAiLimit: 25 });
  });

  test("accepts the two-tier semantic retrieval fields (2.0.0-dev.2)", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put("/api/admin/ticket-ai")
      .set("Cookie", "sid=owner-session")
      .send({ semanticRetrievalEnabled: false, relevanceFloor: 0.05 });
    expect(res.status).toBe(200);
    expect(ticketAiService.saveConfig).toHaveBeenCalledWith({
      semanticRetrievalEnabled: false,
      relevanceFloor: 0.05,
    });
  });
});

describe("knowledge management", () => {
  test("POST qa validates both fields", async () => {
    const { app } = createTestApp();
    const bad = await request(app)
      .post("/api/admin/ticket-ai/knowledge/qa")
      .set("Cookie", "sid=owner-session")
      .send({ question: "only question" });
    expect(bad.status).toBe(400);

    const good = await request(app)
      .post("/api/admin/ticket-ai/knowledge/qa")
      .set("Cookie", "sid=owner-session")
      .send({ question: "q", answer: "a" });
    expect(good.status).toBe(201);
    expect(good.body.id).toBeTruthy();
  });

  test("POST file ingests an accepted text file", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .post("/api/admin/ticket-ai/knowledge/file")
      .set("Cookie", "sid=owner-session")
      .attach("file", Buffer.from("# Handbook\n\nReturn policy text."), {
        filename: "handbook.md",
        contentType: "text/markdown",
      });
    expect(res.status).toBe(201);
    expect(res.body.inserted).toBe(4);
    expect(ticketAiService.ingestFile).toHaveBeenCalledWith(
      expect.objectContaining({ filename: "handbook.md" }),
    );
  });

  test("POST file rejects unsupported extensions before ingestion", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .post("/api/admin/ticket-ai/knowledge/file")
      .set("Cookie", "sid=owner-session")
      .attach("file", Buffer.from("MZ..."), {
        filename: "malware.exe",
        contentType: "application/octet-stream",
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("unsupported_knowledge_type");
    expect(ticketAiService.ingestFile).not.toHaveBeenCalled();
  });

  test("GET lists entries with stats", async () => {
    const { app } = createTestApp();
    const res = await request(app)
      .get("/api/admin/ticket-ai/knowledge")
      .set("Cookie", "sid=owner-session");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.stats.qaCount).toBe(2);
  });

  test("DELETE one and clear-all round-trip", async () => {
    const { app, ticketAiService } = createTestApp();
    const one = await request(app)
      .delete("/api/admin/ticket-ai/knowledge/11111111-1111-4111-8111-111111111111")
      .set("Cookie", "sid=owner-session");
    expect(one.status).toBe(200);
    expect(ticketAiService.deleteKnowledge).toHaveBeenCalledWith(
      "11111111-1111-4111-8111-111111111111",
    );

    const all = await request(app)
      .delete("/api/admin/ticket-ai/knowledge")
      .set("Cookie", "sid=owner-session");
    expect(all.status).toBe(200);
    expect(ticketAiService.clearKnowledge).toHaveBeenCalled();
  });
});

describe("POST /api/admin/ticket-ai/test", () => {
  test("runs the dry-run and returns the pipeline verdict", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .post("/api/admin/ticket-ai/test")
      .set("Cookie", "sid=owner-session")
      .send({ question: "How do I get a refund?" });
    expect(res.status).toBe(200);
    expect(res.body.reason).toBe("answered");
    expect(ticketAiService.dryRun).toHaveBeenCalled();
  });

  test("requires a question", async () => {
    const { app } = createTestApp();
    const res = await request(app)
      .post("/api/admin/ticket-ai/test")
      .set("Cookie", "sid=owner-session")
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("question_required");
  });
});

describe("knowledge view/edit + rebuild + provider tester (dev.6)", () => {
  const validId = "33333333-3333-4333-8333-333333333333";

  test("GET /knowledge/:id returns the full entry", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .get(`/api/admin/ticket-ai/knowledge/${validId}`)
      .set("Cookie", "sid=owner-session");
    expect(res.status).toBe(200);
    expect(res.body.item.id).toBe(validId);
    expect(res.body.item.answer).toBe("A");
    expect(ticketAiService.getKnowledgeItem).toHaveBeenCalledWith(validId);
  });

  test("GET /knowledge/:id 404s on a missing entry and 400s on a bad id", async () => {
    const { app } = createTestApp({
      getKnowledgeItem: vi.fn(async () => null),
    });
    const missing = await request(app)
      .get(`/api/admin/ticket-ai/knowledge/${validId}`)
      .set("Cookie", "sid=owner-session");
    expect(missing.status).toBe(404);

    const badId = await request(app)
      .get("/api/admin/ticket-ai/knowledge/not-a-uuid")
      .set("Cookie", "sid=owner-session");
    expect(badId.status).toBe(400);
  });

  test("PUT /knowledge/:id passes question/answer/content to the service", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .put(`/api/admin/ticket-ai/knowledge/${validId}`)
      .set("Cookie", "sid=owner-session")
      .send({ question: "new q", answer: "new a" });
    expect(res.status).toBe(200);
    expect(ticketAiService.updateKnowledgeItem).toHaveBeenCalledWith(validId, {
      question: "new q",
      answer: "new a",
      content: undefined,
    });
    expect(res.body.item.question).toBe("new q");
  });

  test("POST /rebuild-embeddings returns the rebuild result", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .post("/api/admin/ticket-ai/rebuild-embeddings")
      .set("Cookie", "sid=owner-session");
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(5);
    expect(res.body.embedder).toBe("builtin");
    expect(ticketAiService.rebuildEmbeddings).toHaveBeenCalled();
  });

  test("POST /test-provider forwards draft overrides and returns the checks", async () => {
    const { app, ticketAiService } = createTestApp({
      testProvider: vi.fn(async (overrides) => ({
        checks: [{ id: "connection", ok: Boolean(overrides.apiBaseUrl), detail: "x", latencyMs: 1 }],
        allOk: Boolean(overrides.apiBaseUrl),
      })),
    });
    const res = await request(app)
      .post("/api/admin/ticket-ai/test-provider")
      .set("Cookie", "sid=owner-session")
      .send({ apiBaseUrl: "https://draft.example/v1", apiKey: "draft-key" });
    expect(res.status).toBe(200);
    expect(ticketAiService.testProvider).toHaveBeenCalledWith({
      apiBaseUrl: "https://draft.example/v1",
      apiKey: "draft-key",
    });
    expect(res.body.checks[0].ok).toBe(true);
  });

  test("GET /turns returns the recent assistant activity records (2.0.0-dev.6)", async () => {
    const { app, ticketAiService } = createTestApp();
    const res = await request(app)
      .get("/api/admin/ticket-ai/turns")
      .set("Cookie", "sid=owner-session");
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.turns)).toBe(true);
    expect(res.body.turns[0].reason).toBe("answered");
    expect(ticketAiService.recentAiTurns).toHaveBeenCalled();
  });

  test("new admin endpoints stay owner-gated", async () => {
    const { app } = createTestApp();
    const anonTest = await request(app)
      .post("/api/admin/ticket-ai/test-provider")
      .send({});
    expect([401, 403]).toContain(anonTest.status);
    const nonOwnerRebuild = await request(app)
      .post("/api/admin/ticket-ai/rebuild-embeddings")
      .set("Cookie", "sid=user-session");
    expect([401, 403]).toContain(nonOwnerRebuild.status);
    const nonOwnerTurns = await request(app)
      .get("/api/admin/ticket-ai/turns")
      .set("Cookie", "sid=user-session");
    expect([401, 403]).toContain(nonOwnerTurns.status);
  });
});
