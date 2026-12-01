import { describe, test, expect } from "vitest";
import { formatCompactCount, formatFullCount } from "../../src/utils/numerals.js";

describe("formatFullCount", () => {
  test("formats exact locale strings and empty for non-finite", () => {
    expect(formatFullCount(1234567)).toBe("1,234,567");
    expect(formatFullCount(0)).toBe("0");
    expect(formatFullCount(null)).toBe("");
    expect(formatFullCount(undefined)).toBe("");
    expect(formatFullCount("abc")).toBe("");
  });
});

describe("formatCompactCount", () => {
  test("exact below the threshold", () => {
    expect(formatCompactCount(0)).toBe("0");
    expect(formatCompactCount(999)).toBe("999");
    expect(formatCompactCount(99_999)).toBe("99,999");
    expect(formatCompactCount(99_999)).not.toContain("k");
  });

  test("compacts at/after the default threshold (100,000)", () => {
    expect(formatCompactCount(100_000)).toBe("100k");
    expect(formatCompactCount(123_456)).toBe("123k");
    expect(formatCompactCount(999_999)).toBe("1,000k");
    expect(formatCompactCount(1_234_567)).toBe("1.2M");
    expect(formatCompactCount(98_765_432)).toBe("98.8M");
    expect(formatCompactCount(2_100_000_000)).toBe("2.1B");
  });

  test("one decimal below 100 scale units, none above", () => {
    expect(formatCompactCount(1_590_000)).toBe("1.6M");
    expect(formatCompactCount(123_400_000)).toBe("123M");
  });

  test("persian scale words (fa) with latin digits", () => {
    expect(formatCompactCount(123_456, { lang: "fa" })).toBe("123 هزار");
    expect(formatCompactCount(1_234_567, { lang: "fa" })).toBe("1.2 میلیون");
    expect(formatCompactCount(2_100_000_000, { lang: "fa" })).toBe("2.1 میلیارد");
  });

  test("custom threshold", () => {
    // A tight box can compact earlier.
    expect(formatCompactCount(12_345, { threshold: 10_000 })).toBe("12.3k");
  });

  test("negative and non-finite values", () => {
    expect(formatCompactCount(-150_000)).toBe("-150k");
    expect(formatCompactCount(null)).toBe("");
    expect(formatCompactCount(undefined)).toBe("");
    expect(formatCompactCount(Number.NaN)).toBe("");
  });
});
