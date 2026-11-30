/**
 * AiTab — the owner-facing configuration surface for the ticket AI layer.
 *
 * Uses vi.stubGlobal("fetch", ...) (same pattern as UsersTab.badges) so the
 * self-fetching tab renders from a canned /api/admin/ticket-ai payload.
 * The pinned English dictionary (test/setup/browser-i18n.js) drives the
 * assertions.
 */
import { describe, test, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import AiTab from "../../../src/components/admin/AiTab.jsx";

function mockFetch() {
  const payload = {
    config: {
      enabled: true,
      welcomeMessage: "Welcome! The assistant can help.",
      maxAiMessages: 5,
      apiBaseUrl: "https://llm.example/v1",
      apiKey: "",
      chatModel: "gpt-4o-mini",
      embeddingModel: "text-embedding-3-small",
      similarityThreshold: 0.3,
      contextRows: 4,
      systemPrompt: "",
      hasApiKey: true,
      apiKeyHint: "••••abcd",
      providerReady: true,
    },
    stats: { qaCount: 3, docCount: 7, dimensions: 1536 },
  };
  const knowledge = {
    items: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        kind: "qa",
        question: "How do I get a refund?",
        answerPreview: "Settings → Billing → Refund.",
        title: null,
        contentPreview: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        kind: "doc",
        question: null,
        answerPreview: null,
        title: "handbook.md",
        contentPreview: "Return policy text…",
        chunkIndex: 0,
        createdAt: "2026-01-02T00:00:00Z",
      },
    ],
    stats: { qaCount: 3, docCount: 7, dimensions: 1536 },
  };
  return vi.fn((url) => {
    if (String(url).includes("/api/admin/ticket-ai/knowledge")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(knowledge) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  });
}

describe("AiTab", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("renders the enabled state, provider fields and knowledge entries", async () => {
    vi.stubGlobal("fetch", mockFetch());
    render(<AiTab />);

    await expect
      .element(page.getByText("The assistant answers first in new and reopened tickets"))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("AI provider (BYOK)"))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Knowledge entries (2)"))
      .toBeInTheDocument();
    // The knowledge list shows both entry shapes
    await expect
      .element(page.getByText("How do I get a refund?").first())
      .toBeInTheDocument();
    await expect
      .element(page.getByText("handbook.md").first())
      .toBeInTheDocument();
    // The stored API key hint is surfaced (as the input placeholder), the
    // raw key never rendered
    await expect
      .element(page.getByPlaceholder(/••••abcd/))
      .toBeInTheDocument();
    const html = document.body.innerHTML;
    expect(html).not.toContain("sk-");
  });

  test("the enable toggle is announced as a switch", async () => {
    vi.stubGlobal("fetch", mockFetch());
    render(<AiTab />);
    const toggle = page.getByRole("switch");
    await expect.element(toggle).toBeInTheDocument();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  });
});
