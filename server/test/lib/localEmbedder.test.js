import { describe, test, expect } from "vitest";
import {
  builtinEmbed,
  stemPersian,
  BUILTIN_EMBED_DIM,
  BUILTIN_EMBEDDER_TAG,
} from "../../lib/localEmbedder.js";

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

  // ── The v2 SEMANTIC layer (stemming + concept space) ─────────────────────

  test("THE FIELD REPORT: «چه ساعاتی هستید؟» clears the 0.35 lexical gate against «ساعت کاری: ۸ تا ۱۴»", () => {
    // v1 embedder measured 0.156 — below the 0.35 threshold, the exact
    // "static knowledge base" complaint. The concept space maps «ساعاتی»
    // and «ساعت کاری» onto the SAME c:workhours dimensions.
    const doc = builtinEmbed("ساعت کاری\n۸ تا ۱۴");
    expect(cosine(doc, builtinEmbed("چه ساعاتی هستید؟"))).toBeGreaterThan(0.35);
    expect(cosine(doc, builtinEmbed("ساعات کاری پشتیبانی چیه؟"))).toBeGreaterThan(0.45);
    expect(cosine(doc, builtinEmbed("از چه ساعاتی پاسخگویی دارید؟"))).toBeGreaterThan(0.35);
  });

  test("concept space separates intents: price questions do not match the hours row", () => {
    const doc = builtinEmbed("ساعت کاری\n۸ تا ۱۴");
    expect(cosine(doc, builtinEmbed("قیمت‌ها چقدر است؟"))).toBeLessThan(0.12);
    expect(cosine(doc, builtinEmbed("هزینه اشتراک سالانه چند تومان است؟"))).toBeLessThan(0.12);
    // …and the price row matches its own intent clearly.
    const price = builtinEmbed("هزینه اشتراک سالانه\n۱۰۰ تومان");
    expect(cosine(price, builtinEmbed("قیمت اشتراک چقدره؟"))).toBeGreaterThan(0.35);
  });

  test("concept space works across the whole support domain", () => {
    const pairs = [
      ["گارانتی محصول چقدره؟", "این محصول ۱۸ ماه گارانتی رسمی دارد."],
      ["مرجوع کردن سفارش چطور ممکنه؟", "برای مرجوعی، سفارش تا ۷ روز قابل بازگشت است."],
      ["رمز اکانتتون رو فراموش کردم", "برای بازیابی رمز عبور از دکمه فراموشی رمز استفاده کنید."],
    ];
    for (const [q, doc] of pairs) {
      expect(cosine(builtinEmbed(q), builtinEmbed(doc))).toBeGreaterThan(0.45);
    }
  });

  test("cross-concept questions at least reach the recovery band (never a total miss)", () => {
    // Order↔shipping and shipping↔delivery are RELATED but distinct fields;
    // the concept space gives them partial credit (0.12+) so the two-tier
    // model-judging path gets its chance instead of a hard KB miss.
    const pairs = [
      ["کِی سفارشم به دستم می‌رسه؟", "ارسال سفارش‌ها با پست پیشتاز انجام می‌شود."],
      ["Do you ship internationally?", "We deliver worldwide via postal service."],
    ];
    for (const [q, doc] of pairs) {
      expect(cosine(builtinEmbed(q), builtinEmbed(doc))).toBeGreaterThan(0.15);
    }
  });

  test("the noise floor stays low: unrelated questions never clear the 0.12 relevance floor", () => {
    const doc = builtinEmbed("ساعت کاری\n۸ تا ۱۴");
    expect(cosine(doc, builtinEmbed("چطور رمز عبورم را ریست کنم؟"))).toBeLessThan(0.12);
    expect(cosine(doc, builtinEmbed("سلام خسته نباشید"))).toBeLessThan(0.12);
    const refund = builtinEmbed("How do I get a refund?\nGo to Settings → Billing → Refund.");
    expect(cosine(refund, builtinEmbed("What is the meaning of life?"))).toBeLessThan(0.12);
    expect(cosine(refund, builtinEmbed("Is my payment information secure?"))).toBeLessThan(0.12);
  });

  test("recovery band is still populated: rarer paraphrases land in [0.12, 0.35)", () => {
    // The two-tier model-judging path stays the safety net for these.
    const doc = builtinEmbed("ساعت کاری\n۸ تا ۱۴");
    const inBand = cosine(doc, builtinEmbed("وقت بازگشایی دارید؟"));
    expect(inBand).toBeGreaterThan(0.12);
    expect(inBand).toBeLessThan(0.35);
  });

  test("stemPersian: light stemmer resolves inflections without mangling", () => {
    // inflections
    expect(stemPersian("ساعاتی")).toBe("ساعات");
    expect(stemPersian("کاری")).toBe("کار");
    expect(stemPersian("سفارشاتم")).toBe("سفارش");
    expect(stemPersian("کاربران")).toBe("کاربر");
    expect(stemPersian("خریدها")).toBe("خرید");
    // guarded against mangling
    expect(stemPersian("ایران")).toBe(""); // «ان» strip must not fire
    expect(stemPersian("ساعات")).toBe(""); // «ات» strip must not fire
    expect(stemPersian("های")).toBe(""); // a bare plural marker is not a word
    expect(stemPersian("قیمتش")).toBe(""); // <6 chars: «ش» clitic must not fire
    expect(stemPersian("سفارش")).toBe(""); // «ش» must not strip inside «سفارش»
  });

  test("colloquial possessives land on the right concept via the stem", () => {
    const doc = builtinEmbed("ساعت کاری\n۸ تا ۱۴");
    // «ساعتتون» → stem «ساعت» → c:workhours
    expect(cosine(doc, builtinEmbed("ساعتتون چنده؟"))).toBeGreaterThan(0.35);
  });

  test("exported tag matches the service contract", () => {
    expect(BUILTIN_EMBEDDER_TAG).toBe("builtin");
  });
});
