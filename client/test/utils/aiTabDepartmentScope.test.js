import { describe, expect, test } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Review S7 — department-scoped knowledge (admin panel). AiTab is too
// heavy to mount in a browser test cheaply, so this suite pins the contract
// at the source level (unit project, node environment):
//   - a department selector rides along on BOTH ingest forms (QA + file),
//     the edit modal and the pipeline test;
//   - "" means GLOBAL and is sent as null — never dropped from the payload;
//   - scoped entries show a department badge in the list.

const tabSource = fs.readFileSync(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../src/components/admin/AiTab.jsx",
  ),
  "utf8",
);

describe("AiTab — department-scoped knowledge (review S7)", () => {
  test("every scope surface renders the shared department selector", () => {
    for (const id of ["ai-qa-department", "ai-file-department", "ai-edit-department", "ai-test-department"]) {
      expect(tabSource).toContain(`"${id}"`);
    }
  });

  test("QA ingest always sends departmentId (null = global), never omits it", () => {
    expect(tabSource).toMatch(
      /departmentId: qaDepartment === "" \? null : Number\(qaDepartment\)/,
    );
  });

  test("the edit modal always sends departmentId (null = back to global)", () => {
    expect(tabSource).toMatch(
      /departmentId:\s*\n?\s*editDraft\.departmentId === "" \? null : Number\(editDraft\.departmentId\)/,
    );
  });

  test("file ingest carries the department as a form field", () => {
    expect(tabSource).toMatch(/form\.append\("departmentId", fileDepartment\)/);
  });

  test("the pipeline test exercises the selected department scope", () => {
    expect(tabSource).toMatch(
      /departmentId: testDepartment === "" \? null : Number\(testDepartment\)/,
    );
  });

  test("scoped entries show a department badge in the knowledge list", () => {
    expect(tabSource).toMatch(/item\.departmentId != null \? \(/);
    expect(tabSource).toContain("departmentBadgeTitle");
  });
});
