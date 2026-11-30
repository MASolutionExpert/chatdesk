import { describe, test, expect } from "vitest";
import { builtinEmbed, BUILTIN_EMBED_DIM, BUILTIN_EMBEDDER_TAG } from "../../lib/localEmbedder.js";

function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

describe("built-in local embedder", () => {
  test("produces fixed-dimension, unit-normalized vectors", () => {
    const v = builtinEmbed("چطور رمز عبورم را ریست کنم؟");
    expect(v).toHaveLength(BUILTIN_EMBED_DIM);
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  test("is deterministic", () => {
    expect(builtinEmbed("سلام دنیا")).toEqual(builtinEmbed("سلام دنیا"));
  });

  test("an empty/blank text yields a zero vector (cosine 0, never NaN)", () => {
    const v = builtinEmbed("!!! ###");
    expect(v.every((x) => x === 0)).toBe(true);
    expect(cosine(v, builtinEmbed("سلام"))).toBe(0);
  });

  test("Persian/Arabic letter folding: ي/ك match ی/ک", () => {
    const persian = builtinEmbed("کتاب را باز کن");
    const arabic = builtinEmbed("كتاب را باز كن");
    expect(cosine(persian, arabic)).toBeGreaterThan(0.9);
  });

  test("diacritics and ZWNJ do not break matching", () => {
    const plain = builtinEmbed("می شود مشکل");
    expect(cosine(plain, builtinEmbed("میشود مشکل"))).toBeGreaterThan(0.3);
  });

  test("related questions score clearly higher than unrelated ones", () => {
    const q = builtinEmbed("چطور رمز عبورم را ریست کنم؟");
    const related = builtinEmbed("برای ریست رمز عبور روی دکمه فراموشی رمز کلیک کنید.");
    const unrelated = builtinEmbed("قیمت اشتراک سالانه چقدر است؟");
    expect(cosine(q, related)).toBeGreaterThan(cosine(q, unrelated));
    expect(cosine(q, related)).toBeGreaterThan(0.2);
  });

  test("Latin questions behave the same way", () => {
    const q = builtinEmbed("How do I reset my password?");
    const related = builtinEmbed("To reset your password click the Forgot Password button.");
    const unrelated = builtinEmbed("We ship orders every Monday morning.");
    expect(cosine(q, related)).toBeGreaterThan(cosine(q, unrelated));
  });

  test("morphology: trigrams give stems partial credit", () => {
    const q = builtinEmbed("رمز عبورم را فراموش کردم");
    const related = builtinEmbed("رمزهای عبور فراموش‌شده با ایمیل بازیابی می‌شوند");
    const unrelated = builtinEmbed("فایل پیوست ارسال نمی‌شود");
    expect(cosine(q, related)).toBeGreaterThan(cosine(q, unrelated));
  });

  test("exported tag matches the service contract", () => {
    expect(BUILTIN_EMBEDDER_TAG).toBe("builtin");
  });
});
