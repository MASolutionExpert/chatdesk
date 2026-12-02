import { describe, test, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-react";
import { page, userEvent } from "vitest/browser";
import SupportPickerPage from "../../../src/pages/SupportPickerPage.jsx";
import { LanguageProvider } from "../../../src/i18n/index.js";

// SupportPickerPage (the post-signup department picker) is fully bilingual.
// The global browser setup pins the UI language to English, so the English
// suite renders without extra work; the Persian suite re-seeds the same
// localStorage key ("chatdesk.uiLanguage") before mounting a fresh
// LanguageProvider, the documented override path (see test/setup/browser-i18n.js).

const DEPARTMENTS = [
  { id: 1, name: "Sales", description: "Billing and orders", color: "#10b981" },
  { id: 2, name: "فنی", description: "رفع اشکال محصول", color: "#f59e0b" },
];

function mockDepartments(departments = DEPARTMENTS, { aiHandled = true } = {}) {
  return vi.fn((_url) =>
    Promise.resolve({
      ok: true,
      json: () => Promise.resolve({ departments, aiHandled }),
    }),
  );
}

function seedLang(lang) {
  try {
    window.localStorage.setItem("chatdesk.uiLanguage", lang);
  } catch {
    // storage unavailable — assertions below are the guardrail
  }
}

function renderPicker(user) {
  return render(
    <LanguageProvider>
      <SupportPickerPage
        user={user}
        onNavigateChat={() => {}}
        onSkip={() => {}}
      />
    </LanguageProvider>,
  );
}

describe("SupportPickerPage i18n", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("renders English strings when the UI language is en", async () => {
    seedLang("en");
    vi.stubGlobal("fetch", mockDepartments());
    renderPicker({ username: "0012345678", nickname: "Ali" });

    await expect
      .element(page.getByText("Welcome, Ali!"))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("Which department can help you today?"))
      .toBeInTheDocument();

    // Once the list loads, the submit + skip actions carry English labels.
    await expect
      .element(page.getByRole("button", { name: "Start conversation" }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "I'll do this later" }))
      .toBeInTheDocument();

    // Selecting a department is ALL the picker needs: no message textarea —
    // the conversation starts with the assistant's welcome message in the
    // ticket window (AI-first flow, the departments payload carries
    // aiHandled: true), and the start button enables alone.
    await userEvent.click(page.getByRole("button", { name: "Sales" }));
    await expect
      .element(page.getByRole("textbox"))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "Start conversation" }))
      .toBeEnabled();
  });

  test("shows a required message box when the assistant will NOT greet (aiHandled false)", async () => {
    seedLang("en");
    vi.stubGlobal("fetch", mockDepartments(DEPARTMENTS, { aiHandled: false }));
    renderPicker({ username: "0012345678", nickname: "Ali" });

    await expect
      .element(page.getByRole("button", { name: "Sales" }))
      .toBeInTheDocument();
    // Plain operator ticket: the first message is required (the server
    // refuses empty tickets — review R1), so the message box is shown.
    const box = page.getByRole("textbox");
    await expect.element(box).toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Sales" }));
    await userEvent.click(page.getByRole("button", { name: "Start conversation" }));
    await expect
      .element(page.getByText("A first message is required to open a support ticket."))
      .toBeInTheDocument();
  });

  test("renders Persian strings when the UI language is fa", async () => {
    seedLang("fa");
    vi.stubGlobal("fetch", mockDepartments());
    renderPicker({ username: "0012345678", nickname: "علی" });

    await expect
      .element(page.getByText("خوش آمدید، علی!"))
      .toBeInTheDocument();
    await expect
      .element(page.getByText("امروز کدام بخش می‌تواند به شما کمک کند؟"))
      .toBeInTheDocument();

    await expect
      .element(page.getByRole("button", { name: "شروع گفتگو" }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "بعداً انجام می‌دهم" }))
      .toBeInTheDocument();

    await userEvent.click(page.getByRole("button", { name: "فنی" }));
    await expect
      .element(page.getByRole("textbox"))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "شروع گفتگو" }))
      .toBeEnabled();
  });

  test("shows the translated empty state when no departments exist", async () => {
    seedLang("fa");
    vi.stubGlobal("fetch", mockDepartments([]));
    renderPicker({ username: "0012345678", nickname: "علی" });

    await expect
      .element(
        page.getByText(
          "هنوز بخشی موجود نیست. بعداً می‌توانید از صفحهٔ گفتگو با «تماس با پشتیبانی» شروع کنید.",
        ),
      )
      .toBeInTheDocument();
  });

  test("surfaces the load error when the departments fetch is NOT ok (C-L3)", async () => {
    // A failed load must show the error banner instead of silently
    // defaulting aiHandled=false — a stale flag would hide the message box
    // the server actually requires.
    seedLang("en");
    vi.stubGlobal(
      "fetch",
      vi.fn((_url) =>
        Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.resolve({ departments: [], aiHandled: false }),
        }),
      ),
    );
    renderPicker({ username: "0012345678", nickname: "Ali" });

    await expect
      .element(page.getByText("Could not load departments."))
      .toBeInTheDocument();
  });
});
