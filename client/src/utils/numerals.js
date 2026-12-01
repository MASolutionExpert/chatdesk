/**
 * Count/number scaling helpers — keep big numbers readable and INSIDE their
 * boxes as ChatDesk grows toward millions of messages, threads and files.
 *
 * Two pieces:
 *
 * 1. `formatFullCount(value)` — the exact number, locale-formatted
 *    ("1,234,567"). Used for tooltips/aria-labels, never overflows because it
 *    never renders inline on its own.
 *
 * 2. `formatCompactCount(value, { lang, threshold })` — the DISPLAY form:
 *    exact below `threshold` (default 100,000 — six digits fit everywhere the
 *    UI renders counts, even the 2-column stat grid on a 320px phone), then
 *    compact ("123k", "4.5M", "2.1B") with language-aware scale words
 *    (fa: هزار / میلیون / میلیارد). Digits stay Latin ("en-US") to match every
 *    other count in the UI.
 *
 * Pair it with the CSS guards already applied at the call sites
 * (`tabular-nums` keeps digits from jittering as counts tick up, `min-w-0`
 * + `truncate` on the label line, and `title={full}` so the exact value is
 * always one hover/tap away).
 */

const FULL_LOCALE = "en-US";

// Scale suffixes: [divisor, english, persian].
const SCALES = [
  { divisor: 1_000_000_000, en: "B", fa: "میلیارد" },
  { divisor: 1_000_000, en: "M", fa: "میلیون" },
  { divisor: 1_000, en: "k", fa: "هزار" },
];

export function formatFullCount(value) {
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  return n.toLocaleString(FULL_LOCALE);
}

/**
 * Compact display form of a count.
 * - Non-finite / null / undefined → "" (callers render their own dash).
 * - |n| < threshold → exact locale string.
 * - Otherwise one-decimal compact: 123,456 → "123k", 1,234,567 → "1.2M",
 *   1,234,000,000 → "1.2B". Persian (lang="fa") swaps the suffix word:
 *   1,234,567 → "1.2 میلیون".
 */
export function formatCompactCount(value, { lang = "en", threshold = 100_000 } = {}) {
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  if (abs < threshold) return n.toLocaleString(FULL_LOCALE);

  const scale = SCALES.find((s) => abs >= s.divisor) ?? SCALES[SCALES.length - 1];
  const scaled = n / scale.divisor;
  // One decimal below 100 units of the scale, none above ("12.3M" vs "123M").
  const rounded =
    Math.abs(scaled) < 100
      ? Math.round(scaled * 10) / 10
      : Math.round(scaled);
  const numStr = rounded.toLocaleString(FULL_LOCALE, {
    maximumFractionDigits: 1,
  });
  const suffix = lang === "fa" ? scale.fa : scale.en;
  return lang === "fa" ? `${numStr} ${suffix}` : `${numStr}${suffix}`;
}
