import { describe, expect, test } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 2.0.1-dev.3 field review: the "request human support" (escalate) button in
// the ticket lifecycle strip is a CUSTOMER-only escape hatch. Staff (owner /
// operator) run the ticket through refer/close and must never see the
// escalate button next to them. ChatWindowPanel is too prop-heavy to mount in
// a browser test cheaply, so this suite pins the gating at the source level —
// same pattern as the low4c hook suites (unit project, node environment).

const panelSource = fs.readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../src/components/chat/ChatWindowPanel.jsx",
  ),
  "utf8",
);

describe("ChatWindowPanel — escalate button is customer-only", () => {
  test("the staff viewer gate exists", () => {
    expect(panelSource).toMatch(
      /const isStaffViewer = \["owner", "operator"\]\.includes\(/,
    );
  });

  test("the escalate button renders only for AI tickets viewed by non-staff", () => {
    expect(panelSource).toMatch(/\{isAiHandledTicket && !isStaffViewer \? \(/);
  });

  test("refer/close stay permission-gated (the owner can revoke them per role)", () => {
    expect(panelSource).toMatch(
      /canReferTickets = hasPermission\(user, "ticket\.refer"\)/,
    );
    expect(panelSource).toMatch(
      /canChangeTicketStatus = hasPermission\(user, "ticket\.close"\)/,
    );
  });
});
