import { describe, expect, test } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 2.0.2-dev.2 owner exception: the system owner can delete ANY message of
// ANY type — the channel "only channel owner posts / admins moderate" rule
// is a channel-level feature, never a gag on the instance owner. The
// canDeleteMessageForEveryone callback inside ChatPage.jsx is too embedded in
// the page's state to mount cheaply, so this suite pins the owner bypass at
// the source level (unit project, node environment) — same pattern as the
// escalate-gate suite.

const pageSource = fs.readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../src/pages/ChatPage.jsx",
  ),
  "utf8",
);

describe("ChatPage — message deletion owner exception", () => {
  test("canDeleteMessageForEveryone short-circuits true for the system owner", () => {
    expect(pageSource).toMatch(
      /if \(String\(user\?\.role \|\| ""\)\.toLowerCase\(\) === "owner"\) return true;/,
    );
  });

  test("the owner bypass sits ABOVE the channel gate (channels never hide the menu)", () => {
    const bypassIndex = pageSource.indexOf(
      'if (String(user?.role || "").toLowerCase() === "owner") return true;',
    );
    const channelGateIndex = pageSource.indexOf(
      "if (isActiveChannelChat && !canCurrentUserEditGroup) return false;",
    );
    expect(bypassIndex).toBeGreaterThan(-1);
    expect(channelGateIndex).toBeGreaterThan(bypassIndex);
  });

  test("the saved-messages exclusion still precedes the owner bypass", () => {
    const savedIndex = pageSource.indexOf(
      'String(activeChat?.type || "").toLowerCase() === "saved") return false;',
    );
    const bypassIndex = pageSource.indexOf(
      'if (String(user?.role || "").toLowerCase() === "owner") return true;',
    );
    expect(savedIndex).toBeGreaterThan(-1);
    expect(bypassIndex).toBeGreaterThan(savedIndex);
  });
});
