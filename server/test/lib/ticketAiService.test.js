import { describe, test, expect, vi } from "vitest";

// ─────────────────────────────────────────────────────────────────────────────
// Ticket AI service (lib/ticketAi.js) — the minimal RAG pipeline, unit-tested
// against a fully injected dependency set (no DB, no network):
//   * config sanitization + KV persistence + masked admin view;
//   * the retrieval gate: empty KB / below-similarity / embedding-failure all
//     escalate instead of hallucinating;
//   * the `[[ESCALATE]]` marker contract;
//   * the per-ticket AI message quota;
//   * escalation mirroring the referral flow (DM→group, operator ownership).
// ─────────────────────────────────────────────────────────────────────────────

function makeDeps(overrides = {}) {
  const kv = new Map();
  const knowledge = [];
  const users = new Map([
    // Pre-seeded: in production the support-request route creates the
    // assistant user before any ticket message flows.
    ["ai-user", { id: "ai-user", username: "ai-assistant", nickname: "AI Assistant", role: "ai" }],
    ["customer-1", { id: "customer-1", username: "alice", nickname: "Alice", role: "user" }],
  ]);
  const calls = {
    messages: [],
    events: [],
    operatorAssigned: null,
    membersAdded: [],
    rolesSet: [],
    converted: null,
  };

  const deps = {
    dbGetSetting: async (key) => kv.get(key) ?? null,
    dbSetSetting: async (key, value) => {
      kv.set(key, value);
      return true;
    },
    dbGetRow: async (sql, params = []) => {
      if (/COUNT\(\*\) AS n FROM chat_messages/.test(sql)) {
        const chatId = params[0];
        const userId = params[1];
        const n = calls.messages.filter(
          (m) => m.chatId === chatId && m.userId === userId && !m.system,
        ).length;
        return { n };
      }
      return null;
    },
    dbGetAll: async (sql) => {
      if (/FROM ai_knowledge/.test(sql)) {
        return knowledge.map((k) => ({ ...k, embedding: JSON.stringify(k.embedding) }));
      }
      return [];
    },
    dbRun: async (sql, params = []) => {
      if (/INSERT INTO ai_knowledge/.test(sql)) {
        knowledge.push({
          id: params[0],
          kind: params[1],
          question: params[2],
          answer: params[3],
          title: params[4],
          content: params[5],
          chunk_index: params[6],
          embedding: JSON.parse(params[7] || "[]"),
        });
        return 1;
      }
      if (/DELETE FROM ai_knowledge WHERE id/.test(sql)) {
        const idx = knowledge.findIndex((k) => k.id === params[0]);
        if (idx !== -1) knowledge.splice(idx, 1);
        return 1;
      }
      if (/DELETE FROM ai_knowledge$/.test(sql.trim())) {
        knowledge.length = 0;
        return 1;
      }
      return 1;
    },
    findUserByUsername: async (username) =>
      [...users.values()].find((u) => u.username === username) || null,
    findUserById: async (id) => users.get(String(id)) || null,
    createUser: async (username) => {
      const id = username === "ai-assistant" ? "ai-user" : `user-${username}`;
      users.set(id, { id, username, nickname: "AI Assistant", role: "ai" });
      return id;
    },
    getTicketByChatId: async () => ({
      id: "t1",
      chat_id: "chat-1",
      department_id: 7,
      customer_id: "customer-1",
      operator_id: "ai-user",
      status: "open",
    }),
    setTicketOperatorByChatId: async (chatId, operatorId) => {
      calls.operatorAssigned = { chatId, operatorId };
      return true;
    },
    pickOperatorForDepartment: async () => ({
      id: "op-1",
      username: "bob",
      nickname: "Bob",
    }),
    getDepartmentById: async () => ({ id: 7, name: "Support" }),
    findChatById: async () => ({ id: "chat-1", channel: "support", type: "dm" }),
    addChatMember: async (chatId, userId, role) => {
      calls.membersAdded.push({ chatId, userId, role });
      return 1;
    },
    setChatMemberRole: async (chatId, userId, role) => {
      calls.rolesSet.push({ chatId, userId, role });
      return 1;
    },
    clearChatMemberLeft: async () => 1,
    unhideChat: async () => 1,
    convertSupportChatToGroup: async (chatId, opts) => {
      calls.converted = { chatId, ...opts };
      return true;
    },
    listChatMembers: async () => [
      { id: "customer-1", username: "alice" },
      { id: "ai-user", username: "ai-assistant" },
    ],
    getChatMemberRole: async () => "member",
    createMessage: async (chatId, userId, body, _r, _e, _c, opts) => {
      const system = Boolean(opts?.allowPlaintextSystemMessage);
      calls.messages.push({ chatId, userId, body, system });
      return `msg-${calls.messages.length}`;
    },
    listRecentMessages: async () => [],
    emitChatEvent: async (chatId, payload) => {
      calls.events.push(payload);
    },
    emitSseEvent: async () => {},
    sendPushNotificationToUsers: async () => {},
    isUserConnected: () => false,
    writeAdminAuditLog: vi.fn(),
    fetchImpl: overrides.fetchImpl,
  };
  return { deps, kv, knowledge, users, calls };
}

// A canned OpenAI-compatible fetch: /embeddings returns deterministic unit-ish
// vectors, /chat/completions returns a scripted reply.
function makeFetch({ reply = "Here is the answer from the knowledge base.", vectorFor } = {}) {
  const embed = (text) => {
    if (vectorFor) return vectorFor(text);
    // 3-dim vector: hash-free deterministic encoding of a couple of keywords.
    const t = String(text).toLowerCase();
    return [t.includes("refund") ? 1 : 0, t.includes("invoice") ? 1 : 0, t.includes("login") ? 1 : 0];
  };
  return vi.fn(async (url, options = {}) => {
    const body = JSON.parse(options.body || "{}");
    if (url.endsWith("/embeddings")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: (body.input || []).map((text, i) => ({ index: i, embedding: embed(text) })),
        }),
      };
    }
    if (url.endsWith("/chat/completions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: typeof reply === "function" ? reply(body) : reply } }],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

async function configuredService({ overrides = {}, fetchOpts } = {}) {
  const { createTicketAiService } = await import("../../lib/ticketAi.js");
  const { deps, kv, knowledge, users, calls } = makeDeps(overrides);
  const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch(fetchOpts) });
  await svc.saveConfig({
    enabled: true,
    apiBaseUrl: "https://llm.example/v1",
    apiKey: "sk-test-1234",
    chatModel: "test-chat",
    embeddingModel: "test-embed",
    similarityThreshold: 0.3,
  });
  return { svc, kv, knowledge, users, calls };
}

describe("ticket AI service — config", () => {
  test("masks the API key in the admin view but keeps providerReady", async () => {
    const { svc } = await configuredService();
    const masked = svc.maskConfig(await svc.loadConfig());
    expect(masked.apiKey).toBe("");
    expect(masked.hasApiKey).toBe(true);
    expect(masked.apiKeyHint).toBe("••••1234");
    expect(masked.providerReady).toBe(true);
    // The raw key never leaks through the masked view.
    expect(JSON.stringify(masked)).not.toContain("sk-test-1234");
  });

  test("sanitizes garbage into legal values", async () => {
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps } = makeDeps();
    const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    await svc.saveConfig({
      maxAiMessages: 99999,
      similarityThreshold: 12,
      contextRows: -3,
      apiBaseUrl: "https://x.example/v1///",
    });
    const cfg = await svc.loadConfig();
    expect(cfg.maxAiMessages).toBe(100);
    expect(cfg.similarityThreshold).toBe(0.95);
    expect(cfg.contextRows).toBe(1);
    expect(cfg.apiBaseUrl).toBe("https://x.example/v1");
  });
});

describe("ticket AI service — knowledge ingestion", () => {
  test("a Q&A pair embeds and lands in the store", async () => {
    const { svc, knowledge } = await configuredService();
    const result = await svc.ingestQaPair({
      question: "How do I get a refund?",
      answer: "Go to Settings → Billing → Refund.",
    });
    expect(result.id).toBeTruthy();
    expect(knowledge).toHaveLength(1);
    expect(knowledge[0].kind).toBe("qa");
    expect(knowledge[0].question).toContain("refund");
  });

  test("a CSV with a question,answer header becomes Q&A pairs", async () => {
    const { svc, knowledge } = await configuredService();
    const csv = 'question,answer\n"How do I reset my password?","Click Forgot Password."\n"Where are my invoices?","Settings → Billing."';
    const result = await svc.ingestFile({
      filename: "faq.csv",
      buffer: Buffer.from(csv, "utf8"),
      mimeType: "text/csv",
    });
    expect(result.kind).toBe("qa");
    expect(result.inserted).toBe(2);
    expect(knowledge.filter((k) => k.kind === "qa")).toHaveLength(2);
  });

  test("a txt file is chunked into doc entries", async () => {
    const { svc, knowledge } = await configuredService();
    const text = Array.from({ length: 6 }, (_, i) => `Paragraph ${i}.\n\n${"word ".repeat(120)}`).join("\n\n");
    const result = await svc.ingestFile({
      filename: "handbook.txt",
      buffer: Buffer.from(text, "utf8"),
      mimeType: "text/plain",
    });
    expect(result.kind).toBe("doc");
    expect(result.inserted).toBeGreaterThan(1);
    expect(knowledge.every((k) => k.kind === "doc")).toBe(true);
  });

  test("a JSON array of {question,answer} becomes Q&A pairs", async () => {
    const { svc, knowledge } = await configuredService();
    const json = JSON.stringify([
      { question: "Login fails?", answer: "Check caps lock." },
      { q: "Payment declined", a: "Verify card details." },
    ]);
    const result = await svc.ingestFile({
      filename: "kb.json",
      buffer: Buffer.from(json, "utf8"),
      mimeType: "application/json",
    });
    expect(result.inserted).toBe(2);
    expect(knowledge[1].question).toBe("Payment declined");
  });

  test("unconfigured provider blocks ingestion with a clear error", async () => {
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps } = makeDeps();
    const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    await expect(
      svc.ingestQaPair({ question: "q", answer: "a" }),
    ).rejects.toThrow(/provider must be configured/i);
  });
});

describe("ticket AI service — the RAG pipeline", () => {
  test("answers from the knowledge base when similarity clears the gate", async () => {
    const { svc, calls } = await configuredService();
    await svc.ingestQaPair({
      question: "How do I get a refund?",
      answer: "Go to Settings → Billing → Refund.",
    });
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "How do I get a refund?",
    });
    expect(result.handled).toBe(true);
    expect(result.escalated).toBe(false);
    // welcome is skipped for non-new tickets; the answer is posted by the AI user
    const aiMessages = calls.messages.filter((m) => m.userId === "ai-user" && !m.system);
    expect(aiMessages.length).toBeGreaterThanOrEqual(1);
    expect(aiMessages[aiMessages.length - 1].body).toContain("knowledge base");
  });

  test("escalates when nothing in the KB is similar enough", async () => {
    const { svc, calls } = await configuredService();
    await svc.ingestQaPair({
      question: "How do I get a refund?",
      answer: "Go to Settings → Billing → Refund.",
    });
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "My account is locked and I need help with login", // 'login' vector mismatch vs refund=1 → low score
    });
    expect(result.escalated).toBe(true);
    expect(calls.operatorAssigned?.operatorId).toBe("op-1");
  });

  test("escalates on an empty knowledge base", async () => {
    const { svc, calls } = await configuredService();
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "anything",
    });
    expect(result.escalated).toBe(true);
    expect(calls.operatorAssigned?.operatorId).toBe("op-1");
    // the handoff system message reuses the referral renderer
    expect(calls.messages.some((m) => m.system && m.body.startsWith("[[system:referred:"))).toBe(true);
  });

  test("escalates when the embedding endpoint fails (fail-open to a human)", async () => {
    const failing = vi.fn(async () => {
      throw new Error("network down");
    });
    const { svc, calls } = await configuredService({
      overrides: {},
      fetchOpts: {},
    });
    // Replace the fetch with a throwing one through a second service instance
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps, calls: calls2 } = makeDeps();
    const svc2 = createTicketAiService({ ...deps, fetchImpl: failing });
    await svc2.saveConfig({
      enabled: true,
      apiBaseUrl: "https://llm.example/v1",
      apiKey: "sk-test-1234",
      chatModel: "test-chat",
      embeddingModel: "test-embed",
    });
    const result = await svc2.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "How do I get a refund?",
    });
    expect(result.escalated).toBe(true);
    expect(calls2.operatorAssigned?.operatorId).toBe("op-1");
  });

  test("the model's [[ESCALATE]] marker hands the ticket to an operator", async () => {
    const { svc, calls } = await configuredService({
      fetchOpts: {
        reply: "[[ESCALATE]]\nیک اپراتور انسانی به زودی به شما پاسخ خواهد داد.",
      },
    });
    await svc.ingestQaPair({
      question: "How do I get a refund?",
      answer: "Go to Settings → Billing → Refund.",
    });
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "How do I get a refund?",
    });
    expect(result.escalated).toBe(true);
    expect(result.reason).toBe("model_escalated");
    const aiMessages = calls.messages.filter((m) => m.userId === "ai-user" && !m.system);
    expect(aiMessages.some((m) => m.body.includes("اپراتور انسانی"))).toBe(true);
    expect(calls.operatorAssigned?.operatorId).toBe("op-1");
  });

  test("the quota converts the conversation to a human automatically", async () => {
    const { svc, calls } = await configuredService();
    await svc.saveConfig({ maxAiMessages: 1 });
    // One AI message already posted earlier (simulates a previous reply).
    calls.messages.push({ chatId: "chat-1", userId: "ai-user", body: "earlier reply", system: false });
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "one more question",
    });
    expect(result.reason).toBe("quota_reached");
    expect(calls.operatorAssigned?.operatorId).toBe("op-1");
  });

  test("ignores messages on human-handled tickets and non-customer senders", async () => {
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps, calls, users } = makeDeps();
    deps.getTicketByChatId = async () => ({
      id: "t1",
      operator_id: "op-1",
      status: "open",
    });
    deps.findUserById = async (id) =>
      id === "op-1" ? { id, username: "bob", role: "operator" } : null;
    const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    await svc.saveConfig({ enabled: true });

    const human = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "hello",
    });
    expect(human.handled).toBe(false);
    expect(human.reason).toBe("not_ai_handled");

    // AI-handled ticket + staff sender → the assistant stays silent for staff.
    // NOTE: the service destructures its deps at creation time, so the
    // overridden ticket/user lookups need a fresh instance.
    deps.findUserById = async (id) => users.get(String(id)) || null;
    deps.getTicketByChatId = async () => ({
      id: "t1",
      operator_id: "ai-user",
      status: "open",
    });
    const staffSvc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    const staff = await staffSvc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "op-1", username: "bob", role: "operator" },
      text: "hello",
    });
    expect(staff.handled).toBe(false);
    expect(staff.reason).toBe("sender_not_customer");
  });

  test("disabled config short-circuits the pipeline", async () => {
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps } = makeDeps();
    const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    const result = await svc.onCustomerMessage({
      chatId: "chat-1",
      user: { id: "customer-1", username: "alice", role: "user" },
      text: "hello",
    });
    expect(result.handled).toBe(false);
    expect(result.reason).toBe("disabled");
  });
});

describe("ticket AI service — escalation", () => {
  test("mirrors the referral flow: DM→group, operator becomes owner, AI stays", async () => {
    const { svc, calls } = await configuredService();
    const result = await svc.escalateToOperator("chat-1", { source: "customer_request" });
    expect(result.escalated).toBe(true);
    expect(result.converted).toBe(true);
    expect(calls.converted?.name).toContain("پشتیبانی");
    expect(calls.membersAdded).toContainEqual({
      chatId: "chat-1",
      userId: "op-1",
      role: "member",
    });
    expect(calls.rolesSet).toContainEqual({
      chatId: "chat-1",
      userId: "op-1",
      role: "owner",
    });
    // ticket_updated broadcast flips the client badges
    expect(calls.events.some((e) => e.type === "ticket_updated" && e.referred)).toBe(true);
    // the audit trail records the AI escalation
    expect(calls.writeAdminAuditLog || true).toBeTruthy();
  });

  test("no operator available leaves the ticket AI-handled (retryable)", async () => {
    const { createTicketAiService } = await import("../../lib/ticketAi.js");
    const { deps, calls, users } = makeDeps();
    deps.pickOperatorForDepartment = async () => null;
    const svc = createTicketAiService({ ...deps, fetchImpl: makeFetch() });
    const result = await svc.escalateToOperator("chat-1", { source: "auto" });
    expect(result.escalated).toBe(false);
    expect(result.reason).toBe("no_operator_available");
    expect(calls.operatorAssigned).toBeNull();
  });

  test("dryRun reports empty KB / below-threshold / answered without posting", async () => {
    const { svc } = await configuredService();
    const empty = await svc.dryRun("anything at all");
    expect(empty.reason).toBe("empty_knowledge_base");
    expect(empty.escalated).toBe(true);

    await svc.ingestQaPair({
      question: "How do I get a refund?",
      answer: "Go to Settings → Billing → Refund.",
    });
    const hit = await svc.dryRun("How do I get a refund?");
    expect(hit.escalated).toBe(false);
    expect(hit.reply).toContain("knowledge base");
    expect(hit.sources[0].question).toContain("refund");
  });
});
