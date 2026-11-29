import { describe, test, expect, vi, afterEach } from "vitest";
import { escalateTicketToHuman } from "../../src/api/chatApi.js";

const originalFetch = globalThis.fetch;

// Contract guard for the ticket AI escalation helper: resolves to PARSED
// DATA (never a raw Response) and throws on HTTP errors with the server's
// message — same guarantees the other helpdesk helpers pin down.
describe("chatApi escalateTicketToHuman", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });

  test("resolves to the parsed escalation result", async () => {
    const payload = {
      chatId: "aaaaaaaa-aaa1-4aaa-8aaa-aaaaaaaaaaa1",
      escalated: true,
      converted: true,
      operator: { id: "op-1", username: "bob" },
      ticket: { status: "open", operatorId: "op-1" },
    };
    globalThis.fetch = vi.fn(async (url, options) => {
      expect(url).toContain("/api/support/tickets/aaaaaaaa-aaa1-4aaa-8aaa-aaaaaaaaaaa1/escalate");
      expect(JSON.parse(options.body)).toEqual({ creator: "alice" });
      return { ok: true, status: 200, json: async () => payload };
    });

    const result = await escalateTicketToHuman({
      chatId: "aaaaaaaa-aaa1-4aaa-8aaa-aaaaaaaaaaa1",
      creator: "alice",
    });
    expect(result.escalated).toBe(true);
    expect(result.operator.username).toBe("bob");
  });

  test("throws with the server message on HTTP errors", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({
        error: "No operator is available for this department right now.",
        code: "no_operator_available",
      }),
    }));

    await expect(
      escalateTicketToHuman({
        chatId: "aaaaaaaa-aaa1-4aaa-8aaa-aaaaaaaaaaa1",
        creator: "alice",
      }),
    ).rejects.toThrow(/no operator is available/i);
  });
});
