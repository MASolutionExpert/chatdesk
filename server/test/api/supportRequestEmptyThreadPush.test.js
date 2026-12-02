import { describe, test, expect, vi } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { makeApp, makeUserStore, makeSessionStore } from "../helpers/makeApp.js";

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/support/request — empty (no-text) requests and the operator push:
//
//  * NR1: the "New support request" push fires ONLY when the request actually
//    CREATED the thread or REOPENED its closed ticket. A customer merely
//    re-entering an already-open thread (reuse, ticket stays open) must not
//    push-spam the fair-routed operator — the endpoint is unauthenticated-
//    rate-limited and repeated picker visits would ring the operator's phone.
//  * NR4: the empty-ticket guard (400 message_required, field review R1) runs
//    AFTER the open-thread reuse check: re-entering an open ticket with no
//    message returns the thread instead of locking the customer out. The R1
//    contract is preserved: an empty request with NO thread and AI off still
//    400s, and an empty request with AI on still creates the AI-first ticket.
// ─────────────────────────────────────────────────────────────────────────────

const customerId = "11111111-1111-4111-a111-111111111111";
const operatorId = "22222222-2222-4222-b222-222222222222";
const deptId = 7;
const reusedChatId = "33333333-3333-4333-8333-333333333361";

function makeTicket({ status }) {
  // Mutable like the real registry: the route flips status via
  // setTicketStatusByChatId and re-reads via getTicketByChatId.
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    chatId: reusedChatId,
    departmentId: deptId,
    customerId,
    operatorId,
    status,
    createdAt: "2025-01-01T00:00:00Z",
    closedAt: status === "closed" ? "2025-01-02T00:00:00Z" : null,
  };
}

function createTestApp({
  existingChatId = null,
  existingTicket = null,
  aiOn = false,
} = {}) {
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

  const sendPush = vi.fn().mockResolvedValue({});
  const startAiSession = vi.fn().mockResolvedValue({ started: true });
  const ticketState = existingTicket ? { ...existingTicket } : null;

  const { app } = makeApp({
    sessionStore,
    userStore,
    deps: {
      getDepartmentById: (id) =>
        Number(id) === deptId
          ? { id: deptId, name: "Billing", description: "", active: 1 }
          : null,
      pickOperatorForDepartment: () => ({
        id: operatorId,
        username: "bob",
        nickname: "Bob",
        color: "#10b981",
      }),
      findDmChat: (_c, _o, _opts) => existingChatId,
      getChatDepartmentId: (chatId) =>
        chatId === reusedChatId ? deptId : null,
      markChatDepartment: () => true,
      setTicketDepartmentByChatId: () => true,
      getTicketByChatId: (chatId) =>
        chatId === reusedChatId ? ticketState : null,
      setTicketStatusByChatId: (_chatId, status) => {
        if (ticketState) {
          ticketState.status = status;
          ticketState.closedAt = status === "closed" ? "2025-01-02T00:00:00Z" : null;
        }
        return true;
      },
      sendPushNotificationToUsers: sendPush,
      ticketAiService: aiOn
        ? {
            shouldHandleNewTickets: async () => true,
            startAiSession,
          }
        : {
            shouldHandleNewTickets: async () => false,
            startAiSession,
          },
    },
  });
  return { app, sendPush, startAiSession };
}

const emptyRequest = (app) =>
  request(app)
    .post("/api/support/request")
    .set("Cookie", "sid=alice-session")
    .send({ departmentId: deptId, creator: "alice" });

// The push is fire-and-forget (void async IIFE) — give the event loop a tick
// before asserting on the mock.
const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

describe("POST /api/support/request — empty requests, reuse vs push (NR1/NR4)", () => {
  test("NR1/NR4: re-entering an OPEN thread with no message reuses it and does NOT push", async () => {
    const { app, sendPush, startAiSession } = createTestApp({
      existingChatId: reusedChatId,
      existingTicket: makeTicket({ status: "open" }),
      aiOn: false,
    });

    const res = await emptyRequest(app);
    await flush();

    // NR4: no message_required — the open thread is returned as-is.
    expect(res.status).toBe(201);
    expect(res.body.error).toBeUndefined();
    expect(res.body.code).toBeUndefined();
    expect(res.body.chatId).toBe(reusedChatId);
    expect(res.body.ticket).toEqual({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      status: "open",
    });
    // NR1: reuse with no ticket change → no push, no AI session churn.
    expect(sendPush).not.toHaveBeenCalled();
    expect(startAiSession).not.toHaveBeenCalled();
  });

  test("NR1: an empty AI-first request that CREATES a ticket pushes the operator", async () => {
    const { app, sendPush, startAiSession } = createTestApp({
      existingChatId: null,
      existingTicket: null,
      aiOn: true,
    });

    const res = await emptyRequest(app);
    await flush();

    expect(res.status).toBe(201);
    expect(res.body.startSession).toBe(true);
    expect(startAiSession).toHaveBeenCalledWith({ chatId: res.body.chatId });
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush.mock.calls[0][0]).toEqual(["bob"]);
    expect(sendPush.mock.calls[0][1]).toMatchObject({
      title: "Alice",
      body: "New support request",
      data: { chatId: res.body.chatId },
    });
  });

  test("NR1: an empty request that REOPENS a closed ticket pushes the operator", async () => {
    const { app, sendPush, startAiSession } = createTestApp({
      existingChatId: reusedChatId,
      existingTicket: makeTicket({ status: "closed" }),
      aiOn: false,
    });

    const res = await emptyRequest(app);
    await flush();

    expect(res.status).toBe(201);
    expect(res.body.chatId).toBe(reusedChatId);
    expect(res.body.ticket.status).toBe("open");
    // The ticket actually changed state this request → the push is wanted.
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush.mock.calls[0][1]).toMatchObject({
      body: "New support request",
    });
    // AI is off — no session start even though the ticket reopened.
    expect(startAiSession).not.toHaveBeenCalled();
  });

  test("R1 preserved: an empty request with NO thread and AI off still 400s message_required", async () => {
    const { app, sendPush } = createTestApp({
      existingChatId: null,
      existingTicket: null,
      aiOn: false,
    });

    const res = await emptyRequest(app);
    await flush();

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("message_required");
    expect(sendPush).not.toHaveBeenCalled();
  });

  test("push behavior with a message is unchanged: a text message on a reused open thread still pushes the text", async () => {
    const { app, sendPush } = createTestApp({
      existingChatId: reusedChatId,
      existingTicket: makeTicket({ status: "open" }),
      aiOn: false,
    });

    const res = await request(app)
      .post("/api/support/request")
      .set("Cookie", "sid=alice-session")
      .send({
        departmentId: deptId,
        creator: "alice",
        message: "it broke again",
      });
    await flush();

    expect(res.status).toBe(201);
    expect(res.body.chatId).toBe(reusedChatId);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush.mock.calls[0][1]).toMatchObject({
      title: "Alice",
      body: "it broke again",
    });
  });
});
