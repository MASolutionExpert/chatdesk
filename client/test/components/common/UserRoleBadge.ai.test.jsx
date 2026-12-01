/**
 * UserRoleBadge — the "ai" role renders the violet bot badge for the
 * synthetic ai-assistant user; unknown roles still render nothing (no crash
 * on stale payloads).
 */
import { describe, test, expect } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import UserRoleBadge from "../../../src/components/common/UserRoleBadge.jsx";

describe("UserRoleBadge ai role", () => {
  test("renders the AI Assistant badge for role 'ai'", async () => {
    render(<UserRoleBadge role="ai" />);
    const badge = page.getByLabelText("AI Assistant");
    await expect.element(badge).toBeInTheDocument();
  });

  test("renders nothing for unknown roles (silent, no crash)", async () => {
    render(<UserRoleBadge role="wizard" />);
    const imgs = await page.getByRole("img").elements();
    expect(imgs.length).toBe(0);
  });
});
