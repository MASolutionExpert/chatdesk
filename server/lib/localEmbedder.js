/**
 * Built-in local embedder — a dependency-free, fully in-process vectorizer
 * for the ticket-AI knowledge base.
 *
 * WHY THIS EXISTS: the RAG layer must not depend on an external embeddings
 * endpoint. The owner only ever has to provide a CHAT model (base URL + key
 * + model name); retrieval and knowledge ingestion always work, offline,
 * with zero extra provider calls and zero embedding cost, because this
 * module turns text into vectors locally.
 *
 * HOW IT WORKS (hashing-trick bag of n-grams, the classic "poor man's
 * embedding" that needs no model download and no npm package):
 *   1. Persian-aware normalization: lowercase, Arabic→Persian letter
 *      folding (ي→ی, ك→ک), alef/hamza variants folded (أ إ آ ٱ → ا,
 *      ؤ→و, ئ ى→ی, ة→ه), Persian AND Arabic-Indic digits folded to
 *      ASCII (۰-۹, ٠-٩ → 0-9), diacritics/tatweel stripped, ZWNJ treated
 *      as a separator (so «می‌شود» matches "می شود").
 *   2. Tokenize on anything that is not a Unicode letter/number — the old
 *      ASCII+Arabic class kept Persian punctuation inside tokens (the
 *      trailing «؟» of almost every customer question broke the word-gram
 *      match of the last word; field review).
 *   3. A small Persian/English stop-word list is dropped before hashing —
 *      function words (چطور, را, کنم, the, is, how) made unrelated
 *      questions clear the similarity gate (field review: two unrelated
 *      Persian questions scored 0.266 vs the 0.25 threshold).
 *   4. Every token contributes its WORD shape (weight 2 — whole-word
 *      matches dominate) plus its character TRIGRAMS (weight 1 — they
 *      capture stems and morphology: «رمز», «رمزها», "reset"/"resetting").
 *   5. Each gram is hashed (FNV-1a) into a fixed 512-dim vector; counts are
 *      sublinear (1 + ln c) and the vector is L2-normalized, so plain
 *      cosine similarity ranks candidates exactly like the provider path.
 *
 * It is a lexical-semantic matcher, not a deep model: paraphrases with no
 * shared words will score low (same as any keyword retriever). The upside —
 * determinism, zero cost, zero network, zero latency, and it never fails a
 * customer message because an embeddings endpoint is down (the pipeline
 * already treats retrieval failure as non-fatal).
 */

export const BUILTIN_EMBEDDER_TAG = "builtin";
export const BUILTIN_EMBED_DIM = 512;

// Word grams carry double weight: a shared WORD is a much stronger signal
// than a shared 3-character fragment.
const WORD_WEIGHT = 2;
const TRIGRAM_WEIGHT = 1;

// High-frequency function words that carry (almost) no topic signal. Kept
// deliberately tiny — every stop word removed is a shingle fewer, and a
// question made ONLY of stop words must still produce a stable (near-zero)
// vector, never an error.
const STOP_WORDS = new Set([
  // Persian
  "از", "به", "که", "این", "آن", "را", "با", "برای", "و", "در", "است", "هست",
  "هستم", "هستید", "بود", "شد", "شده", "می", "های", "هایم", "یک", "تا", "هم",
  "نیز", "یا", "اما", "اگر", "چطور", "چگونه", "چیست", "چه", "کی", "کجا",
  "چرا", "چند", "مثل", "مثلا", "کنم", "کنید", "کند", "کن", "بکنم", "میخواهم",
  "می\u200cخواهم", "درباره", "روی", "رو", "خود", "خودم", "شما", "ما", "من", "او",
  "آنها", "آن\u200cها", "بله", "خیر", "لطفا", "لطفاً", "سلام", "ممنون", "تشکر",
  // English
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "to", "of",
  "in", "on", "for", "with", "and", "or", "but", "if", "how", "what", "when",
  "where", "why", "which", "who", "do", "does", "did", "can", "could",
  "should", "would", "i", "you", "we", "they", "it", "my", "your", "our",
  "please", "hello", "hi", "thanks", "thank", "about", "at", "by", "from",
]);

function foldPersian(text) {
  return (
    String(text || "")
      .toLowerCase()
      // Arabic Yeh/Kaf → Persian forms, so «كتاب» matches «کتاب».
      .replace(/\u064A/g, "\u06CC")
      .replace(/\u0643/g, "\u06A9")
      // Alef/hamza variants → bare alef («آدرس» matches «ادرس»), alef
      // maksura → yeh («على» matches «علی»), yeh-shaped hamza carriers,
      // teh marbuta → heh («مسأله» matches «مسئله»/«مساله»).
      .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
      .replace(/\u0649/g, "\u06CC")
      .replace(/[\u0626\u0621]/g, "\u06CC")
      .replace(/\u0624/g, "\u0648")
      .replace(/\u0629/g, "\u0647")
      // Persian (۰-۹) and Arabic-Indic (٠-٩) digits → ASCII, so
      // «سفارش ۱۲۳» matches "سفارش 123".
      .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      // Arabic diacritics (fathatan..sukun), superscript alef and tatweel.
      .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
      // ZWNJ/RLM/LRM act as separators, not letters («می‌شود» → "می شود").
      .replace(/[\u200B-\u200F]/g, " ")
  );
}

// FNV-1a, 32-bit — tiny, fast, well-scattered; the modulo of its unsigned
// value picks the bucket.
function hashGram(gram) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < gram.length; i += 1) {
    hash ^= gram.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function builtinEmbed(text) {
  const normalized = foldPersian(text);
  // Unicode letter/number split: Persian punctuation (؟ ، ؛ ٪) and any
  // other script's punctuation now ends a token instead of hiding inside
  // it. Non-Latin/non-Arabic letters (Cyrillic, accented Latin) tokenize
  // properly too.
  const tokens = normalized
    .split(/[^\p{L}\p{N}]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 64)
    // Stop-word removal happens AFTER tokenization (the ZWNJ separator can
    // split a listed multi-char form, so exact matching is what we want).
    .filter((t) => !STOP_WORDS.has(t));

  const counts = new Map();
  const addGram = (gram, weight) => {
    if (!gram) return;
    counts.set(gram, (counts.get(gram) || 0) + weight);
  };

  for (const token of tokens) {
    addGram(token, WORD_WEIGHT);
    const padded = `#${token}#`;
    for (let i = 0; i + 3 <= padded.length; i += 1) {
      addGram(padded.slice(i, i + 3), TRIGRAM_WEIGHT);
    }
  }

  const vector = new Array(BUILTIN_EMBED_DIM).fill(0);
  for (const [gram, count] of counts) {
    // Sublinear term frequency: repeating a word 10× must not dominate.
    vector[hashGram(gram) % BUILTIN_EMBED_DIM] += (1 + Math.log(count)) * 1;
  }

  let norm = 0;
  for (const v of vector) norm += v * v;
  norm = Math.sqrt(norm);
  if (!norm) return vector;
  return vector.map((v) => v / norm);
}
