import { describe, test, expect } from "vitest";
import {
  normalizePersianDigits,
  isValidNationalId,
  isAllSameDigits,
} from "../../src/utils/digits.js";

describe("normalizePersianDigits", () => {
  test("converts Persian digits (۰-۹) to ASCII", () => {
    expect(normalizePersianDigits("۱۲۳۴۵۶۷۸۹۰")).toBe("1234567890");
  });

  test("converts Arabic-Indic digits (٠-٩) to ASCII", () => {
    expect(normalizePersianDigits("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
  });

  test("leaves ASCII digits untouched", () => {
    expect(normalizePersianDigits("1234567890")).toBe("1234567890");
  });

  test("passes letters and symbols through", () => {
    expect(normalizePersianDigits("a۱.b")).toBe("a1.b");
  });

  test("handles null/undefined safely", () => {
    expect(normalizePersianDigits(null)).toBe("");
    expect(normalizePersianDigits(undefined)).toBe("");
  });
});

describe("isValidNationalId", () => {
  test("accepts a 10-digit number", () => {
    expect(isValidNationalId("1000000001")).toBe(true);
  });

  test("accepts a Persian-digit national ID", () => {
    expect(isValidNationalId("۱۰۰۰۰۰۰۰۰۱")).toBe(true);
  });

  test("rejects shorter or longer numbers", () => {
    expect(isValidNationalId("100000000")).toBe(false);
    expect(isValidNationalId("10000000001")).toBe(false);
  });

  test("rejects letters and mixed input", () => {
    expect(isValidNationalId("alice")).toBe(false);
    expect(isValidNationalId("1000000a01")).toBe(false);
  });

  test("rejects all-same-digit numbers", () => {
    expect(isValidNationalId("1111111111")).toBe(false);
    expect(isValidNationalId("0000000000")).toBe(false);
  });

  test("rejects empty input", () => {
    expect(isValidNationalId("")).toBe(false);
  });
});

describe("isAllSameDigits", () => {
  test("detects repeated single digit", () => {
    expect(isAllSameDigits("9999999999")).toBe(true);
  });

  test("passes mixed digits", () => {
    expect(isAllSameDigits("1234567890")).toBe(false);
  });
});
