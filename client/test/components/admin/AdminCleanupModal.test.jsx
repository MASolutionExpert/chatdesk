import { describe, test, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import AdminCleanupModal from "../../../src/components/admin/AdminCleanupModal.jsx";
import { LanguageProvider } from "../../../src/i18n/index.js";

// Owner-only retention cleanup modal: scope → time range → preview → typed
// confirm → purge. The tests mock the two maintenance endpoints and pin the
// UI language to English (global browser setup).

const PREVIEW = {
  scope: "tickets",
  from: "2024-01-01",
  to: "2026-07-01",
  messages: 1_234_567,
  files: 891,
  bytes: 4096,
  chats: 2,
  tickets: 2,
};

const SUMMARY = {
  deletedMessages: 1_234_567,
  deletedChats: 2,
  deletedTickets: 2,
  deletedFileRows: 891,
};

function mockApi() {
  return vi.fn((url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (String(url).endsWith("/cleanup/preview")) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ ok: true, preview: { ...PREVIEW, scope: body.scope } }),
      });
    }
    if (String(url).endsWith("/cleanup")) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ ok: true, summary: SUMMARY, filesRemovedFromDisk: 891 }),
      });
    }
    return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
  });
}

function renderModal() {
  return render(
    <LanguageProvider>
      <AdminCleanupModal open onClose={() => {}} />
    </LanguageProvider>,
  );
}

describe("AdminCleanupModal", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("purge stays disabled until a non-empty preview exists", async () => {
    const fetchMock = mockApi();
    vi.stubGlobal("fetch", fetchMock);
    renderModal();

    const purge = page.getByRole("button", { name: "Purge now" });
    await expect.element(purge).toBeDisabled();

    await userEvent.click(page.getByRole("button", { name: "Preview" }));
    await expect
      .element(page.getByText("Support chats / tickets"))
      .toBeInTheDocument();
    // Compact scaling: 1,234,567 messages render as "1.2M" — never a raw
    // seven-digit number spilling out of the row.
    await expect.element(page.getByText("1.2M")).toBeInTheDocument();

    await expect.element(purge).toBeEnabled();
  });

  test("full purge flow through the typed confirmation", async () => {
    const fetchMock = mockApi();
    vi.stubGlobal("fetch", fetchMock);
    renderModal();

    await userEvent.click(page.getByRole("button", { name: "Preview" }));
    await expect.element(page.getByText("Support chats / tickets")).toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "Purge now" }));
    // Typed confirmation gate.
    const confirmButton = page.getByRole("button", { name: "Confirm" });
    await expect.element(confirmButton).toBeDisabled();
    await userEvent.type(page.getByPlaceholder("purge history"), "purge history");
    await expect.element(confirmButton).toBeEnabled();
    await userEvent.click(confirmButton);

    await expect.element(page.getByText("History purged")).toBeInTheDocument();
    await expect
      .element(page.getByText(/support chats/))
      .toBeInTheDocument();
    // Exactly two API calls happened: one preview + one purge.
    const cleanupCalls = fetchMock.mock.calls.filter(([, o]) =>
      String(o?.body || "").includes("purge history"),
    );
    expect(cleanupCalls).toHaveLength(1);
  });
});
