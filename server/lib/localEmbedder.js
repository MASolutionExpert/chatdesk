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
 *   1. Light Persian-aware normalization: lowercase, Arabic→Persian letter
 *      folding (ي→ی, ك→ک), diacritics/tatweel stripped, ZWNJ treated as a
 *      separator (so «می‌شود» matches "می شود").
 *   2. Tokenize on anything that is not a letter/digit (Persian + Latin).
 *   3. Every token contributes its WORD shape (weight 2 — whole-word
 *      matches dominate) plus its character TRIGRAMS (weight 1 — they
 *      capture stems and morphology: «رمز», «رمزها», "reset"/"resetting").
 *   4. Each gram is hashed (FNV-1a) into a fixed 512-dim vector; counts are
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

function foldPersian(text) {
  return String(text || "")
    .toLowerCase()
    // Arabic Yeh/Kaf → Persian forms, so «كتاب» matches «کتاب».
    .replace(/\u064A/g, "\u06CC")
    .replace(/\u0643/g, "\u06A9")
    // Arabic diacritics (fathatan..sukun), superscript alef and tatweel.
    .replace(/[\u064B-\u0652\u0670\u0640]/g, "")
    // ZWNJ/RLM/LRM act as separators, not letters («می‌شود» → "می شود").
    .replace(/[\u200B-\u200F]/g, " ");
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
  const tokens = normalized
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter((t) => t.length >= 2 && t.length <= 64);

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
