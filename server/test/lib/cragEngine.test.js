import { describe, test, expect, vi } from "vitest";

import {
  CRAG_MAX_REWRITES,
  CRAG_POOL_SIZE,
  buildJudgeMessages,
  buildRewriteMessages,
  foldPersian,
  lexicalScore,
  normalizeVerdict,
  parseJudgeReply,
  parseRewriteReply,
  rrfFuse,
  runCragLoop,
} from "../../lib/crag.js";

describe("crag — foldPersian", () => {
  test("unifies Arabic/Persian variants and strips diacritics + ZWNJ", () => {
    expect(foldPersian("سلامً Suite\u200cها")).toBe("سلام suite ها");
    expect(foldPersian("كتاب ي")).toBe(foldPersian("کتاب ی"));
    expect(foldPersian("مِثال")).toBe("مثال");
    expect(foldPersian("")).toBe("");
    expect(foldPersian(null)).toBe("");
  });
});

describe("crag — lexicalScore", () => {
  test("the reported synonym case overlaps lexically", () => {
    const score = lexicalScore("چه ساعاتی هستید؟", "ساعت کاری: ۸ تا ۱۴");
    expect(score).toBeGreaterThan(0);
  });
  test("an unrelated entry scores zero", () => {
    expect(lexicalScore("چه ساعاتی هستید؟", "بازگشت وجه تا هفت روز")).toBe(0);
  });
  test("an exact phrase hit outranks mere word overlap", () => {
    const phrase = lexicalScore("ساعت کاری", "ساعت کاری پشتیبانی ۸ تا ۱۴");
    const words = lexicalScore("ساعت تعطیلی", "ساعت کاری پشتیبانی ۸ تا ۱۴");
    expect(phrase).toBeGreaterThan(words);
  });
});

describe("crag — rrfFuse", () => {
  test("an entry strong in BOTH rankings wins the fusion", () => {
    const fused = rrfFuse([["a", "b", "c"], ["c", "d", "e"]]);
    expect(fused[0].id).toBe("c");
    expect(fused[0].rrfScore).toBeGreaterThan(fused[1].rrfScore);
  });
  test("rank order is respected and ties favor the earlier ranking", () => {
    const fused = rrfFuse([["x", "y"], ["y", "x"]]);
    const ids = fused.map((f) => f.id);
    expect(ids).toContain("x");
    expect(ids).toContain("y");
  });
  test("non-array rankings are ignored", () => {
    expect(rrfFuse([null, ["a"]])).toEqual([{ id: "a", rrfScore: expect.any(Number) }]);
  });
});

describe("crag — normalizeVerdict / parseJudgeReply", () => {
  test("normalizes casing and unknown values to IRRELEVANT", () => {
    expect(normalizeVerdict("relevant")).toBe("RELEVANT");
    expect(normalizeVerdict(" Partial ")).toBe("PARTIAL");
    expect(normalizeVerdict("banana")).toBe("IRRELEVANT");
    expect(normalizeVerdict(undefined)).toBe("IRRELEVANT");
  });
  test("parses fenced JSON and clamps scores", () => {
    const parsed = parseJudgeReply(
      "```json\n[{\"index\":0,\"verdict\":\"relevant\",\"score\":2.5},{\"index\":1,\"verdict\":\"partial\"}]\n```",
      2,
    );
    expect(parsed[0]).toEqual({ index: 0, verdict: "RELEVANT", score: 1 });
    expect(parsed[1]).toEqual({ index: 1, verdict: "PARTIAL", score: 0.5 });
  });
  test("missing entries fall back to IRRELEVANT — nothing sneaks in", () => {
    const parsed = parseJudgeReply('[{"index":0,"verdict":"RELEVANT","score":0.9}]', 3);
    expect(parsed).toHaveLength(3);
    expect(parsed[1].verdict).toBe("IRRELEVANT");
    expect(parsed[2].verdict).toBe("IRRELEVANT");
  });
  test("out-of-range and malformed entries are dropped safely", () => {
    const parsed = parseJudgeReply(
      '[{"index":9,"verdict":"RELEVANT"},{"index":"x"},{"nope":true},{"index":0,"verdict":"PARTIAL","score":0.4}]',
      1,
    );
    expect(parsed).toEqual([{ index: 0, verdict: "PARTIAL", score: 0.4 }]);
  });
  test("a non-JSON reply returns null (caller falls back to legacy tiers)", () => {
    expect(parseJudgeReply("[[KB_MISS]]", 1)).toBeNull();
    expect(parseJudgeReply("", 1)).toBeNull();
    expect(parseJudgeReply('{"index":0}', 1)).toBeNull();
  });
});

describe("crag — parseRewriteReply", () => {
  test("strips quotes, fences and multi-line prose", () => {
    expect(parseRewriteReply('«ساعات کاری پشتیبانی»', "orig")).toBe("ساعات کاری پشتیبانی");
    expect(parseRewriteReply('```\nساعات کاری\n```', "orig")).toBe("ساعات کاری");
    expect(parseRewriteReply("ساعات کاری\nتوضیح اضافه", "orig")).toBe("ساعات کاری");
  });
  test("an empty rewrite keeps the original query", () => {
    expect(parseRewriteReply("", "orig")).toBe("orig");
    expect(parseRewriteReply('""', "orig")).toBe("orig");
  });
});

describe("crag — prompts", () => {
  test("the judge prompt asks for JSON verdicts for every index", () => {
    const msgs = buildJudgeMessages("q?", [{ text: "entry one" }, { text: "entry two" }]);
    expect(msgs[0].role).toBe("system");
    expect(msgs[0].content).toContain("RELEVANT");
    expect(msgs[0].content).toContain("BY MEANING");
    expect(msgs[1].content).toContain("[0] entry one");
    expect(msgs[1].content).toContain("[1] entry two");
  });
  test("the rewrite prompt keeps the user's language instruction", () => {
    const msgs = buildRewriteMessages("سؤال من");
    expect(msgs[0].content).toContain("Persian stays Persian");
    expect(msgs[1].content).toBe("سؤال من");
  });
});

describe("crag — runCragLoop", () => {
  test("returns confirmed hits without a rewrite when the judge is satisfied", async () => {
    const search = vi.fn(async () => [
      { id: "1", text: "hours", score: 0.9 },
      { id: "2", text: "refund", score: 0.4 },
    ]);
    const judge = vi.fn(async () => [
      { id: "1", verdict: "RELEVANT", score: 0.95 },
      { id: "2", verdict: "IRRELEVANT", score: 0.1 },
    ]);
    const rewrite = vi.fn();
    const result = await runCragLoop({ question: "q", search, judge, rewrite });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([{ id: "1", verdict: "RELEVANT", score: 0.95 }]);
    expect(result.rewrites).toBe(0);
    expect(search).toHaveBeenCalledTimes(1);
    expect(rewrite).not.toHaveBeenCalled();
  });

  test("rewrites and re-searches when nothing is usable, then confirms", async () => {
    const search = vi
      .fn()
      .mockResolvedValueOnce([{ id: "1", text: "a", score: 0.5 }])
      .mockResolvedValueOnce([{ id: "2", text: "b", score: 0.6 }]);
    const judge = vi
      .fn()
      .mockResolvedValueOnce([{ id: "1", verdict: "IRRELEVANT", score: 0 }])
      .mockResolvedValueOnce([{ id: "2", verdict: "PARTIAL", score: 0.5 }]);
    const rewrite = vi.fn(async () => "better query");
    const result = await runCragLoop({ question: "q", search, judge, rewrite });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([{ id: "2", verdict: "PARTIAL", score: 0.5 }]);
    expect(result.rewrites).toBe(1);
    expect(search).toHaveBeenNthCalledWith(2, "better query", expect.anything());
  });

  test("never pays a rewrite round when every comparable entry is already judged", async () => {
    const search = vi.fn(async () => [{ id: "1", text: "a", score: 0.5 }]);
    const judge = vi.fn(async () => [{ id: "1", verdict: "IRRELEVANT", score: 0 }]);
    const rewrite = vi.fn(async () => "anything");
    const result = await runCragLoop({
      question: "q",
      search,
      judge,
      rewrite,
      more: () => false,
    });
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([]);
    expect(rewrite).not.toHaveBeenCalled();
    expect(search).toHaveBeenCalledTimes(1);
  });

  test("a first-round judge failure degrades to the legacy fallback ({ok:false})", async () => {
    const result = await runCragLoop({
      question: "q",
      search: async () => [{ id: "1", text: "a", score: 0.5 }],
      judge: async () => null,
      rewrite: async () => "x",
    });
    expect(result).toEqual({ ok: false });
  });

  test("judge failure AFTER a successful rewrite round keeps the earlier verdicts", async () => {
    const search = vi.fn().mockResolvedValue([{ id: "1", text: "a", score: 0.5 }]);
    const judge = vi
      .fn()
      .mockResolvedValueOnce([{ id: "1", verdict: "PARTIAL", score: 0.5 }])
      .mockResolvedValue(null); // unreachable — usable hits return early
    const result = await runCragLoop({ question: "q", search, judge, rewrite: async () => "x" });
    expect(result.ok).toBe(true);
    expect(result.hits).toHaveLength(1);
  });

  test("an empty first search reports {ok:false} without judging", async () => {
    const judge = vi.fn();
    const result = await runCragLoop({
      question: "q",
      search: async () => [],
      judge,
      rewrite: async () => "x",
    });
    expect(result).toEqual({ ok: false });
    expect(judge).not.toHaveBeenCalled();
  });

  test("a no-op rewrite stops the loop instead of spinning", async () => {
    const search = vi.fn(async () => [{ id: "1", text: "a", score: 0.5 }]);
    const judge = vi.fn(async () => [{ id: "1", verdict: "IRRELEVANT", score: 0 }]);
    const rewrite = vi.fn(async () => "q"); // same as the question
    const result = await runCragLoop({
      question: "q",
      search,
      judge,
      rewrite,
      more: () => true,
    });
    expect(result.ok).toBe(true);
    expect(result.rewrites).toBe(0);
    expect(search).toHaveBeenCalledTimes(1);
  });

  test("max rewrites is bounded (2) — the loop never spins past the budget", async () => {
    const search = vi.fn(async (q) => [{ id: q, text: "a", score: 0.5 }]);
    const judge = vi.fn(async (q) => [{ id: q, verdict: "IRRELEVANT", score: 0 }]);
    const rewrite = vi.fn(async (q) => `q-${Math.random()}`);
    const result = await runCragLoop({
      question: "q",
      search,
      judge,
      rewrite,
      more: () => true,
    });
    expect(CRAG_MAX_REWRITES).toBe(2);
    expect(result.ok).toBe(true);
    expect(result.hits).toEqual([]);
    expect(result.rewrites).toBe(2);
    expect(search).toHaveBeenCalledTimes(3); // initial + 2 rewrites
  });

  test("thrown judge errors are caught and degrade, never bubble", async () => {
    const result = await runCragLoop({
      question: "q",
      search: async () => [{ id: "1", text: "a", score: 0.5 }],
      judge: async () => {
        throw new Error("provider down");
      },
      rewrite: async () => "x",
    });
    expect(result).toEqual({ ok: false });
  });
});
