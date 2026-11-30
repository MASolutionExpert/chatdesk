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

function mockFetch({ staleRows = 0 } = {}) {
  const payload = {
    config: {
      enabled: true,
      welcomeMessage: "Welcome! The assistant can help.",
      maxAiMessages: 5,
      dailyAiLimit: 0,
      apiBaseUrl: "https://llm.example/v1",
      apiKey: "",
      chatModel: "gpt-4o-mini",
      embeddingMethod: "builtin",
      embeddingModel: "text-embedding-3-small",
      similarityThreshold: 0.25,
      contextRows: 4,
      systemPrompt: "",
      groundingMode: "strict",
      smallTalkEnabled: true,
      kbMissMessage: "Not covered by my knowledge base — press human support.",
      hasApiKey: true,
      apiKeyHint: "••••abcd",
      providerReady: true,
    },
    stats: { qaCount: 3, docCount: 7, dimensions: 1536, embedder: "builtin", staleRows },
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
        embedder: "builtin",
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
        embedder: "provider",
        createdAt: "2026-01-02T00:00:00Z",
      },
    ],
    stats: { qaCount: 3, docCount: 7, dimensions: 1536, embedder: "builtin", staleRows },
  };
  const fn = vi.fn((url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    if (method === "POST" && String(url).includes("/test-provider")) {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            checks: [
              { id: "connection", ok: true, detail: "Reachable, key accepted — 42 models listed.", latencyMs: 8 },
              { id: "auth", ok: true, detail: "Reachable, key accepted — 42 models listed.", latencyMs: 8 },
              { id: "chat_model", ok: true, detail: 'Model "gpt-4o-mini" completed a test reply.', latencyMs: 21 },
              { id: "embedding_model", ok: true, detail: "Built-in local embedder — no external endpoint needed.", latencyMs: 0, skipped: true },
            ],
            allOk: true,
            embeddingMethod: "builtin",
          }),
      });
    }
    if (method === "POST" && String(url).includes("/rebuild-embeddings")) {
      // After a rebuild the refreshed list has no stale rows.
      knowledge.stats = { ...knowledge.stats, staleRows: 0 };
      fn.rebuilt = true;
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ updated: 5, embedder: "builtin" }) });
    }
    if (method === "PUT" && String(url).includes("/knowledge/")) {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            item: { id: "11111111-1111-4111-8111-111111111111", kind: "qa", question: "edited?", answer: "yes", embedder: "builtin" },
          }),
      });
    }
    if (method === "GET" && /\/knowledge\/[0-9a-f-]+$/.test(String(url))) {
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            item: {
              id: "11111111-1111-4111-8111-111111111111",
              kind: "qa",
              question: "How do I get a refund?",
              answer: "Settings → Billing → Refund.",
              embedder: "builtin",
            },
          }),
      });
    }
    if (String(url).includes("/api/admin/ticket-ai/knowledge")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(knowledge) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  });
  return fn;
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
    // Two switches exist now (enable + strict-mode small talk); the status
    // section's enable toggle is the first one in the DOM.
    const toggle = page.getByRole("switch").first();
    await expect.element(toggle).toBeInTheDocument();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
  });

  test("the CRAG answering mode shows the knowledge-miss message in strict mode and saves the grounding fields", async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(<AiTab />);

    await expect.element(page.getByText("Knowledge entries (2)")).toBeInTheDocument();

    // Strict (default): the KB-miss template is editable.
    const modeSelect = page.getByLabelText("Answering mode");
    await expect.element(modeSelect).toHaveValue("strict");
    const missBox = page.getByLabelText("Knowledge-miss message");
    await expect.element(missBox).toHaveValue("Not covered by my knowledge base — press human support.");

    // Balanced hides the KB-miss template (general answers are allowed).
    await modeSelect.selectOptions("balanced");
    await expect.element(page.getByLabelText("Knowledge-miss message")).not.toBeInTheDocument();

    // Two "Save settings" buttons now exist (behavior + BYOK sections); the
    // CRAG fields live in the behavior section — click THAT one.
    await page.getByRole("button", { name: "Save settings" }).first().click();
    const putCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).endsWith("/api/admin/ticket-ai") && String(options?.method) === "PUT",
    );
    expect(putCall).toBeTruthy();
    const body = JSON.parse(putCall[1].body);
    expect(body.groundingMode).toBe("balanced");
    expect(typeof body.smallTalkEnabled).toBe("boolean");
    expect(body.kbMissMessage).toBe("Not covered by my knowledge base — press human support.");
  });

  test("the daily reply cap field and the behavior-section save button persist the value", async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(<AiTab />);

    await expect.element(page.getByText("Knowledge entries (2)")).toBeInTheDocument();

    const daily = page.getByLabelText("Daily AI reply cap (per ticket)");
    await expect.element(daily).toHaveValue(0);
    await daily.fill("20");

    // The behavior section carries its OWN save button (same style as the
    // BYOK one) — clicking it persists every behavior field including the
    // daily cap.
    await page.getByRole("button", { name: "Save settings" }).first().click();
    const putCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).endsWith("/api/admin/ticket-ai") && String(options?.method) === "PUT",
    );
    expect(putCall).toBeTruthy();
    const body = JSON.parse(putCall[1].body);
    expect(body.dailyAiLimit).toBe(20);
    expect(body.maxAiMessages).toBe(5);
    expect(typeof body.systemPrompt).toBe("string");
  });

  test("the provider connection test shows the staged per-check results", async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(<AiTab />);

    await expect.element(page.getByText("Knowledge entries (2)")).toBeInTheDocument();
    await page.getByRole("button", { name: "Test connection" }).click();

    await expect
      .element(page.getByText("Connection to AI server"))
      .toBeInTheDocument();
    await expect
      .element(page.getByText(/Reachable, key accepted/).first())
      .toBeInTheDocument();
    await expect
      .element(page.getByText(/completed a test reply/))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Built-in local embedder — no external endpoint needed."))
      .toBeInTheDocument();
    // The tester ran against the form's values, including the draft key slot.
    const testCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/test-provider") && String(options?.method) === "POST",
    );
    expect(testCall).toBeTruthy();
    expect(JSON.parse(testCall[1].body).apiBaseUrl).toBe("https://llm.example/v1");
  });

  test("stale-embedder rows surface a warning with a working rebuild action", async () => {
    const fetchMock = mockFetch({ staleRows: 2 });
    vi.stubGlobal("fetch", fetchMock);
    render(<AiTab />);

    await expect.element(page.getByText("Knowledge entries (2)")).toBeInTheDocument();
    await expect
      .element(page.getByText(/were embedded by a different method than the currently selected/))
      .toBeInTheDocument();

    await page.getByRole("button", { name: "Rebuild embeddings" }).click();

    // The rebuild POST fired and the refreshed list cleared the banner.
    const rebuildCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/rebuild-embeddings") && String(options?.method) === "POST",
    );
    expect(rebuildCall).toBeTruthy();
    await expect
      .element(page.getByText(/were embedded by a different method than the currently selected/))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByText("5 knowledge entries re-embedded."))
      .toBeInTheDocument();
  });

  test("the knowledge edit modal opens, loads the full entry and saves", async () => {
    const fetchMock = mockFetch();
    vi.stubGlobal("fetch", fetchMock);
    render(<AiTab />);

    await expect.element(page.getByText("Knowledge entries (2)")).toBeInTheDocument();
    await page.getByRole("button", { name: "Edit", exact: true }).first().click();

    // The modal loads the FULL entry (answer beyond the 300-char preview).
    await expect.element(page.getByText("Edit Q&A pair")).toBeInTheDocument();
    const questionBox = page
      .getByLabelText("Edit knowledge entry")
      .getByLabelText("Question (as customers would phrase it)");
    await expect.element(questionBox).toBeInTheDocument();
    await expect.element(questionBox).toHaveValue("How do I get a refund?");

    await page.getByRole("button", { name: "Save changes" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    const putCall = fetchMock.mock.calls.find(
      ([url, options]) =>
        String(url).includes("/knowledge/1111") && String(options?.method) === "PUT",
    );
    expect(putCall).toBeTruthy();
    expect(JSON.parse(putCall[1].body)).toEqual({
      question: "How do I get a refund?",
      answer: "Settings → Billing → Refund.",
    });
  });
});
