import { describe, test, expect } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import AuthFormFields from "../../../src/components/auth/AuthFormFields.jsx";

// Render helper: the component needs the i18n provider from useI18n(). The
// AuthHeader test renders the bare component — check how it resolves i18n.
// AuthFormFields uses useI18n() directly, so it needs the LanguageProvider.
import { LanguageProvider } from "../../../src/i18n/index.js";

function renderFields(props = {}) {
  return render(
    <LanguageProvider>
      <AuthFormFields
        isLogin={false}
        canSignup={true}
        showPassword={false}
        setShowPassword={() => {}}
        showConfirmPassword={false}
        setShowConfirmPassword={() => {}}
        nicknameLength={0}
        setNicknameLength={() => {}}
        usernameLength={0}
        setUsernameLength={() => {}}
        loading={false}
        onSubmit={() => {}}
        {...props}
      />
    </LanguageProvider>,
  );
}

describe("AuthFormFields national-ID rule", () => {
  test("signup shows the National ID label with a 10-digit pattern", async () => {
    renderFields({ isLogin: false });
    await expect.element(page.getByText("National ID")).toBeInTheDocument();
    const input = page.getByPlaceholder("1234567890");
    await expect.element(input).toBeInTheDocument();
  });

  test("login shows the combined national-ID-or-user-ID label", async () => {
    renderFields({ isLogin: true, canSignup: false });
    await expect
      .element(page.getByText("National ID or user ID"))
      .toBeInTheDocument();
  });
});
