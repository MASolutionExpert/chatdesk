import { describe, test, expect, vi, beforeEach } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { makeApp, makeUserStore, makeSessionStore } from "../helpers/makeApp.js";

// ─────────────────────────────────────────────────────────────────────────────
// Ticket AI layer — the customer-facing routes:
//   * POST /api/support/tickets/:chatId/escalate hands an AI-handled ticket
//     to the fair operator routing (chat members only, support chats only);
//   * the admin /api/admin/ticket-ai* configuration + knowledge endpoints are
//     covered separately (see ticketAiAdmin.test.js).
// The service itself is a stub here: the escalation CONTRACT at the HTTP
// boundary is what these tests pin down.
// ─────────────────────────────────────────────────────────────────────────────

const chatId = "33333333-3333-4333-8333-333333333351";
const customerId = "11111111-1111-4111-a111-111111111111";
const outsiderId = "66666666-6666-4666-8666-666666666666";

function createTestApp({ service, chat = null } = {}) {
  const sessionStore = makeSessionStore();
  const userStore = makeUserStore([
    {
      id: customerId,
      username: "alice",
      password_hash: bcrypt.hashSync("secret123", 4),
      nickname: "Alice",
      avatar_url: null,
      color: "#10b981",
      status: "online",
      role: "user",
      banned: false,
    },
    {
      id: outsiderId,
      username: "mallory",
      password_hash: bcrypt.hashSync("secret123", 4),
      nickname: "Mallory",
      avatar_url: null,
      color: "#ef4444",
      status: "online",
      role: "user",
      banned: false,
    },
  ]);
  sessionStore.createSession(customerId, "alice-session");
  sessionStore.createSession(outsiderId, "mallory-session");

  return makeApp({
    sessionStore,
    userStore,
    deps: {
      findChatById: () => chat,
      getChatMemberRole: (cId, userId) =>
        cId === chatId && userId === customerId ? "member" : null,
      ticketAiService: service,
    },
  }).app;
}

describe("POST /api/support/tickets/:chatId/escalate", () => {
  test("hands an AI-handled ticket to a human operator (member request)", async () => {
    const escalateToOperator = vi.fn().mockResolvedValue({
      escalated: true,
      converted: true,
      operator: { id: "op-1", username: "bob" },
      ticket: { status: "open", operatorId: "op-1" },
    });
    const app = createTestApp({
      service: { escalateToOperator },
      chat: { id: chatId, channel: "support", type: "dm" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=alice-session")
      .send({ creator: "alice" });

    expect(res.status).toBe(200);
    expect(res.body.escalated).toBe(true);
    expect(res.body.operator.username).toBe("bob");
    expect(escalateToOperator).toHaveBeenCalledWith(chatId, {
      source: "customer_request",
    });
  });

  test("reports already-human tickets without error", async () => {
    const escalateToOperator = vi.fn().mockResolvedValue({
      escalated: false,
      reason: "already_human",
    });
    const app = createTestApp({
      service: { escalateToOperator },
      chat: { id: chatId, channel: "support", type: "group" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=alice-session")
      .send({ creator: "alice" });

    expect(res.status).toBe(200);
    expect(res.body.escalated).toBe(false);
    expect(res.body.alreadyHuman).toBe(true);
  });

  test("503 with a clear code when no operator is available", async () => {
    const escalateToOperator = vi.fn().mockResolvedValue({
      escalated: false,
      reason: "no_operator_available",
    });
    const app = createTestApp({
      service: { escalateToOperator },
      chat: { id: chatId, channel: "support", type: "dm" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=alice-session")
      .send({ creator: "alice" });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe("no_operator_available");
  });

  test("refuses non-support chats (400 not_a_ticket)", async () => {
    const escalateToOperator = vi.fn();
    const app = createTestApp({
      service: { escalateToOperator },
      chat: { id: chatId, channel: "direct", type: "dm" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=alice-session")
      .send({ creator: "alice" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("not_a_ticket");
    expect(escalateToOperator).not.toHaveBeenCalled();
  });

  test("refuses non-members (403) without touching the service", async () => {
    const escalateToOperator = vi.fn();
    const app = createTestApp({
      service: { escalateToOperator },
      chat: { id: chatId, channel: "support", type: "dm" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=mallory-session")
      .send({ creator: "mallory" });

    expect(res.status).toBe(403);
    expect(escalateToOperator).not.toHaveBeenCalled();
  });

  test("requires an authenticated session", async () => {
    const app = createTestApp({
      service: { escalateToOperator: vi.fn() },
      chat: { id: chatId, channel: "support", type: "dm" },
    });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .send({ creator: "alice" });

    expect(res.status).toBe(401);
  });

  test("routes stay unregistered when no ticketAiService is wired", async () => {
    const app = createTestApp({ service: null });

    const res = await request(app)
      .post(`/api/support/tickets/${chatId}/escalate`)
      .set("Cookie", "sid=alice-session")
      .send({ creator: "alice" });

    expect([404, 400]).toContain(res.status);
  });
});

describe("POST /api/support/request with the AI layer enabled", () => {
  // The AI branch of the support-request route (revised workflow): fair
  // routing runs EXACTLY as before (the operator is assigned at creation
  // and is the customer's counterpart), and the assistant only takes the
  // FIRST answering turn via startSession.
  test("keeps the fair operator routing and fires the assistant session hook", async () => {
    const operatorId = "22222222-2222-4222-b222-222222222222";
    const onCustomerMessage = vi.fn().mockResolvedValue({ handled: true });
    const deptId = 7;

    const sessionStore = makeSessionStore();
    const userStore = makeUserStore([
      {
        id: customerId,
        username: "alice",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Alice",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "user",
        banned: false,
        department_id: null,
      },
      {
        id: operatorId,
        username: "bob",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Bob",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "operator",
        banned: false,
        department_id: deptId,
      },
    ]);
    sessionStore.createSession(customerId, "alice-session");

    const calls = { createTicketRow: [], addChatMember: [] };
    const { app } = makeApp({
      sessionStore,
      userStore,
      deps: {
        listDepartments: () => [
          { id: deptId, name: "Support", color: "#10b981", active: true },
        ],
        getDepartmentById: () => ({ id: deptId, name: "Support", active: true }),
        // Fair routing runs as always — the AI layer never defers it.
        pickOperatorForDepartment: () => ({
          id: operatorId,
          username: "bob",
          nickname: "Bob",
        }),
        findDmChat: () => null,
        createChat: () => chatId,
        addChatMember: (cId, userId, role) => {
          calls.addChatMember.push({ cId, userId, role });
          return 1;
        },
        markChatDepartment: () => 1,
        unhideChat: () => 1,
        getChatDepartmentId: () => null,
        setTicketDepartmentByChatId: () => 1,
        createTicketRow: (payload) => {
          calls.createTicketRow.push(payload);
          return "ticket-1";
        },
        getTicketByChatId: () => null,
        createMessage: () => "message-1",
        emitChatEvent: vi.fn(),
        emitSseEvent: vi.fn(),
        sendPushNotificationToUsers: async () => {},
        ticketAiService: {
          shouldHandleNewTickets: async () => true,
          onCustomerMessage,
        },
      },
    });

    const res = await request(app)
      .post("/api/support/request")
      .set("Cookie", "sid=alice-session")
      .send({ departmentId: deptId, message: "Where is my invoice?", creator: "alice" });

    expect(res.status).toBe(201);
    expect(res.body.aiHandled).toBe(true);
    expect(res.body.startSession).toBe(true);
    // The customer's counterpart is the fairly-routed HUMAN operator.
    expect(res.body.operator.username).toBe("bob");
    expect(calls.addChatMember).toContainEqual({
      cId: chatId,
      userId: operatorId,
      role: "member",
    });
    // The ticket belongs to the human operator from the very first message.
    expect(calls.createTicketRow[0].operatorId).toBe(operatorId);
    // The assistant hook fired for the first message as a fresh session.
    await new Promise((r) => setTimeout(r, 10));
    expect(onCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId,
        text: "Where is my invoice?",
        startSession: true,
      }),
    );
  });

  test("reopening a closed thread repeats the AI flow with a fresh session", async () => {
    const operatorId = "22222222-2222-4222-b222-222222222222";
    const onCustomerMessage = vi.fn().mockResolvedValue({ handled: true });
    const deptId = 7;

    const sessionStore = makeSessionStore();
    const userStore = makeUserStore([
      {
        id: customerId,
        username: "alice",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Alice",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "user",
        banned: false,
      },
      {
        id: operatorId,
        username: "bob",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Bob",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "operator",
        banned: false,
        department_id: deptId,
      },
    ]);
    sessionStore.createSession(customerId, "alice-session");

    const statuses = [];
    const { app } = makeApp({
      sessionStore,
      userStore,
      deps: {
        listDepartments: () => [{ id: deptId, name: "Support", active: true }],
        getDepartmentById: () => ({ id: deptId, name: "Support", active: true }),
        pickOperatorForDepartment: () => ({
          id: operatorId,
          username: "bob",
          nickname: "Bob",
        }),
        // The customer↔operator pair already has a support thread whose
        // ticket was closed — the request reopens it.
        findDmChat: () => chatId,
        unhideChat: () => 1,
        getChatDepartmentId: () => deptId,
        setTicketStatusByChatId: (cId, status) => {
          statuses.push(status);
          return 1;
        },
        createTicketRow: () => {
          throw new Error("a reused thread must not create a second ticket");
        },
        getTicketByChatId: () => ({
          id: "ticket-1",
          chatId,
          departmentId: deptId,
          customerId,
          operatorId,
          status: "closed",
          aiActive: false,
          aiReplies: 2,
        }),
        createMessage: () => "message-1",
        emitChatEvent: vi.fn(),
        emitSseEvent: vi.fn(),
        sendPushNotificationToUsers: async () => {},
        ticketAiService: {
          shouldHandleNewTickets: async () => true,
          onCustomerMessage,
        },
      },
    });

    const res = await request(app)
      .post("/api/support/request")
      .set("Cookie", "sid=alice-session")
      .send({ departmentId: deptId, message: "It broke again", creator: "alice" });

    expect(res.status).toBe(201);
    expect(res.body.startSession).toBe(true);
    expect(statuses).toEqual(["open"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(onCustomerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ chatId, startSession: true }),
    );
  });

  test("a department-only request (no first message) creates the ticket and starts the AI session", async () => {
    const operatorId = "22222222-2222-4222-b222-222222222222";
    const onCustomerMessage = vi.fn().mockResolvedValue({ handled: true });
    const startAiSession = vi.fn().mockResolvedValue({ started: true });
    const deptId = 7;

    const sessionStore = makeSessionStore();
    const userStore = makeUserStore([
      {
        id: customerId,
        username: "alice",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Alice",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "user",
        banned: false,
        department_id: null,
      },
      {
        id: operatorId,
        username: "bob",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Bob",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "operator",
        banned: false,
        department_id: deptId,
      },
    ]);
    sessionStore.createSession(customerId, "alice-session");

    const calls = { createTicketRow: [], createMessage: [] };
    const { app } = makeApp({
      sessionStore,
      userStore,
      deps: {
        listDepartments: () => [
          { id: deptId, name: "Support", color: "#10b981", active: true },
        ],
        getDepartmentById: () => ({ id: deptId, name: "Support", active: true }),
        pickOperatorForDepartment: () => ({
          id: operatorId,
          username: "bob",
          nickname: "Bob",
        }),
        findDmChat: () => null,
        createChat: () => chatId,
        addChatMember: () => 1,
        markChatDepartment: () => 1,
        unhideChat: () => 1,
        getChatDepartmentId: () => null,
        setTicketDepartmentByChatId: () => 1,
        createTicketRow: (payload) => {
          calls.createTicketRow.push(payload);
          return "ticket-1";
        },
        getTicketByChatId: () => null,
        createMessage: (...args) => {
          calls.createMessage.push(args);
          return "message-1";
        },
        emitChatEvent: vi.fn(),
        emitSseEvent: vi.fn(),
        sendPushNotificationToUsers: async () => {},
        ticketAiService: {
          shouldHandleNewTickets: async () => true,
          onCustomerMessage,
          startAiSession,
        },
      },
    });

    // No `message` field at all — the department-only picker flow.
    const res = await request(app)
      .post("/api/support/request")
      .set("Cookie", "sid=alice-session")
      .send({ departmentId: deptId, creator: "alice" });

    expect(res.status).toBe(201);
    expect(res.body.aiHandled).toBe(true);
    expect(res.body.startSession).toBe(true);
    // No customer message was posted — the conversation starts empty and the
    // welcome message is what the customer finds in the window.
    expect(calls.createMessage).toHaveLength(0);
    // The AI session hook fired (welcome message, ai_active → 1).
    await new Promise((r) => setTimeout(r, 10));
    expect(startAiSession).toHaveBeenCalledWith({ chatId });
    expect(onCustomerMessage).not.toHaveBeenCalled();
    // The operator is still assigned exactly like before.
    expect(calls.createTicketRow[0].operatorId).toBe(operatorId);
  });

  test("falls back to the fair operator routing when AI is disabled", async () => {
    const operatorId = "22222222-2222-4222-b222-222222222222";
    const sessionStore = makeSessionStore();
    const userStore = makeUserStore([
      {
        id: customerId,
        username: "alice",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Alice",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "user",
        banned: false,
      },
      {
        id: operatorId,
        username: "bob",
        password_hash: bcrypt.hashSync("secret123", 4),
        nickname: "Bob",
        avatar_url: null,
        color: "#10b981",
        status: "online",
        role: "operator",
        banned: false,
      },
    ]);
    sessionStore.createSession(customerId, "alice-session");

    const onCustomerMessage = vi.fn();
    const { app } = makeApp({
      sessionStore,
      userStore,
      deps: {
        listDepartments: () => [{ id: 7, name: "Support", active: true }],
        getDepartmentById: () => ({ id: 7, name: "Support", active: true }),
        pickOperatorForDepartment: () => ({
          id: operatorId,
          username: "bob",
          nickname: "Bob",
        }),
        findDmChat: () => null,
        createChat: () => chatId,
        addChatMember: () => 1,
        markChatDepartment: () => 1,
        unhideChat: () => 1,
        getChatDepartmentId: () => null,
        setTicketDepartmentByChatId: () => 1,
        createTicketRow: () => "ticket-1",
        getTicketByChatId: () => null,
        createMessage: () => "message-1",
        emitChatEvent: vi.fn(),
        emitSseEvent: vi.fn(),
        sendPushNotificationToUsers: async () => {},
        ticketAiService: {
          shouldHandleNewTickets: async () => false,
          onCustomerMessage,
        },
      },
    });

    const res = await request(app)
      .post("/api/support/request")
      .set("Cookie", "sid=alice-session")
      .send({ departmentId: 7, message: "Hello", creator: "alice" });

    expect(res.status).toBe(201);
    expect(res.body.aiHandled).toBe(false);
    expect(res.body.startSession).toBe(false);
    expect(res.body.operator.username).toBe("bob");
    await new Promise((r) => setTimeout(r, 10));
    expect(onCustomerMessage).not.toHaveBeenCalled();
  });
});
