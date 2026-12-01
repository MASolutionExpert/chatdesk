/**
 * Built-in local embedder — a dependency-free, fully in-process SEMANTIC
 * vectorizer for the ticket-AI knowledge base (the "qragy-style" internal
 * engine: no model download, no npm package, no external endpoint).
 *
 * WHY THIS EXISTS: the RAG layer must not depend on an external embeddings
 * endpoint. The owner only ever has to provide a CHAT model (base URL + key
 * + model name); retrieval and knowledge ingestion always work, offline,
 * with zero extra provider calls and zero embedding cost, because this
 * module turns text into vectors locally.
 *
 * THE v2 SEMANTIC LAYER (field report 2.0.0-dev.2): the pure lexical
 * embedder answered «چه ساعاتی هستید؟» with "not in my knowledge" because
 * the knowledge row «ساعت کاری: ۸ تا ۱۴» scored 0.156 — below the 0.35
 * lexical threshold. Word shape alone cannot bridge morphology and
 * synonyms. The engine now adds two meaning-preserving layers between
 * normalization and hashing:
 *
 *   1. PERSIAN LIGHT STEMMING — suffix stripping over folded tokens
 *      (tr/comparative, های plural+clitics, ها plural, ات/ان Arabic-style
 *      plurals with a length guard, ام possessive, ی indefinite/relative),
 *      two bounded passes, minimum stem length 3-4 so words like «ایران»
 *      are never mangled. The stem becomes an extra (lighter) word gram,
 *      so «کاری» and «کار» share mass even when the concept map misses.
 *
 *   2. CONCEPT SPACE (the actual "vector of meaning") — a curated map of
 *      ~12 support-domain semantic fields (working hours, price, payment,
 *      shipping, warranty, refunds, contact, account, orders, problems,
 *      discounts, tracking). Every token (and its stem) that belongs to a
 *      field emits a shared CONCEPT gram with the highest weight — so
 *      «ساعاتی», «ساعات», «وقت», «پاسخگویی» and «ساعت کاری» all land on
 *      the SAME dimensions and cosine similarity compares MEANINGS, not
 *      spellings. This is exactly how tiny internal retrieval engines stay
 *      semantic without a neural model: the map IS the learned space, and
 *      it is deterministic, auditable and extensible.
 *
 * The hashing core below is unchanged: every gram is hashed (FNV-1a) into
 * a fixed 512-dim vector, counts are sublinear (1 + ln c) and the vector
 * is L2-normalized — plain cosine similarity ranks candidates exactly
 * like the provider path. Determinism, zero cost, zero network, zero
 * latency; it never fails a customer message because an endpoint is down.
 */

export const BUILTIN_EMBEDDER_TAG = "builtin";
export const BUILTIN_EMBED_DIM = 512;

// Gram weights. The CONCEPT gram carries the most weight — a shared
// semantic field is the strongest "same meaning" signal this engine has.
const CONCEPT_WEIGHT = 3;
const WORD_WEIGHT = 2;
// The stem is a weaker signal than the raw word (it fires for suffix
// variants, some of them coincidental), but still beats a 3-char fragment.
const STEM_WEIGHT = 1;
const TRIGRAM_WEIGHT = 1;

// High-frequency function words that carry (almost) no topic signal. Kept
// deliberately tiny — every stop word removed is a shingle fewer, and a
// question made ONLY of stop words must still produce a stable (near-zero)
// vector, never an error.
const STOP_WORDS = new Set([
  // Persian
  "از", "به", "که", "این", "آن", "را", "با", "برای", "و", "در", "است", "هست",
  "هستم", "هستید", "بود", "شد", "شده", "می", "های", "هایم", "ها", "یک", "تا",
  "هم", "نیز", "یا", "اما", "اگر", "چطور", "چگونه", "چیست", "چه", "کی", "کجا",
  "چرا", "چند", "مثل", "مثلا", "کنم", "کنید", "کند", "کن", "بکنم", "میخواهم",
  "می\u200cخواهم", "درباره", "روی", "رو", "خود", "خودم", "شما", "ما", "من", "او",
  "آنها", "آن\u200cها", "بله", "خیر", "لطفا", "لطفاً", "سلام", "ممنون", "تشکر",
  "میکنم", "میکنید", "میکنه", "میشه", "میخوام", "میخوای", "دارید", "دارم",
  "داره", "بده", "بدم", "بخوام", "نیست", "نیستید", "میخواستم", "میتونم",
  "میتونید", "بگیرم", "بگیرید",
  // English
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "to", "of",
  "in", "on", "for", "with", "and", "or", "but", "if", "how", "what", "when",
  "where", "why", "which", "who", "do", "does", "did", "can", "could",
  "should", "would", "i", "you", "we", "they", "it", "my", "your", "our",
  "please", "hello", "hi", "thanks", "thank", "about", "at", "by", "from",
]);

/**
 * The concept space — the semantic heart of the engine. Each entry is
 * [conceptId, [folded surface forms...]]. Keys MUST already be in folded
 * form (lowercase, Persian ی/ک, bare alef — «آدرس» is stored as «ادرس»
 * because the normalizer folds alef-madda). Both customer questions and
 * knowledge rows run through the SAME map, so different surface forms of
 * one intent collide in the vector space:
 *
 *   «چه ساعاتی هستید؟» → c:workhours     «ساعت کاری: ۸ تا ۱۴» → c:workhours
 *   «قیمتش چنده؟»      → c:price         «هزینه اشتراک: ۱۰۰ تومان» → c:price
 *
 * Lookup also tries the light stem, so unlisted inflections still land
 * («گارانتی‌ها» → stem «گارانتی» → c:warranty).
 */
const CONCEPT_GROUPS = [
  ["workhours", [
    "ساعت", "ساعات", "ساعتی", "ساعتتون", "وقت", "وقتها", "وقتتون", "اوقات",
    "کاری", "کار", "اداری", "پاسخگویی", "پاسخگوی", "شیفت", "باز", "بازگشایی",
    "تعطیل", "تعطیلی", "تعطیلات", "روزانه", "روزها",
    "hour", "hours", "office",
  ]],
  ["price", [
    "قیمت", "قیمتی", "قیمتا", "قیمتها", "قیمتتون", "قیمتش", "قیمته", "قیمتهما",
    "هزینه", "هزینهها", "هزینهها", "مبلغ", "بها", "نرخ", "تومان", "ریال",
    "پول", "پولی", "چقدر", "چقدره", "چنده", "چقدرش", "هزینهش",
    "price", "cost", "fee",
  ]],
  ["payment", [
    "پرداخت", "پرداختها", "کارت", "بانک", "بانکی", "واریز", "درگاه", "قسط",
    "تراکنش", "شتاب",
    "payment", "pay", "card", "bank",
  ]],
  ["shipping", [
    "ارسال", "ارسالها", "پست", "پستی", "مرسوله", "مرسولات", "تحویل", "پیک",
    "باربری", "حمل", "تحویلش",
    "shipping", "delivery", "deliver", "ship", "shipment",
  ]],
  ["warranty", [
    "گارانتی", "گارانتیها", "ضمانت", "تضمین", "تعویض", "اصل", "اصالت",
    "اورجینال",
    "warranty", "guarantee",
  ]],
  ["refund", [
    "مرجوع", "مرجوعی", "مرجوعیات", "برگشت", "بازگشت", "استرداد", "پسگیری",
    "کنسل", "کنسلی", "لغو", "انصراف", "عودت",
    "refund", "return", "cancel", "cancellation",
  ]],
  ["contact", [
    "تماس", "شماره", "تلفن", "موبایل", "همراه", "ادرس", "ایمیل", "ارتباط",
    "واتساپ", "تلگرام",
    "contact", "phone", "email", "address", "telephone",
  ]],
  ["account", [
    "حساب", "اکانت", "اکانتی", "اکانتتون", "کاربری", "کاربر", "رمز", "پسورد",
    "ورود", "خروج", "لاگین", "ثبتنام", "عضویت", "پروفایل",
    "account", "password", "login", "logout", "signup", "register", "user",
  ]],
  ["order", [
    "سفارش", "سفارشات", "سفارشها", "سفارشم", "خرید", "خریدها", "رزرو", "سبد",
    "فاکتور", "رسید",
    "order", "purchase", "buy", "invoice", "receipt",
  ]],
  ["support", [
    "پشتیبانی", "مشکل", "مشکلها", "مشکلات", "ایراد", "خطا", "خطاها", "باگ",
    "خراب", "خرابی", "تعمیر", "تعمیرات", "رفع", "اشکال", "دیباگ",
    "support", "help", "problem", "issue", "error", "bug", "broken", "fix",
    "repair",
  ]],
  ["discount", [
    "تخفیف", "تخفیفها", "تخفیفات", "کوپن", "حراج",
    "discount", "sale", "coupon", "promo",
  ]],
  ["tracking", [
    "پیگیری", "رهگیری", "وضعیت", "وضعیتی", "رسیدپست",
    "tracking", "track", "status", "follow",
  ]],
];

// form → concept id, pre-folded at module load (defensive: re-fold so a
// future edit of the table cannot silently store unfolded keys).
const CONCEPT_MAP = (() => {
  const map = new Map();
  for (const [id, forms] of CONCEPT_GROUPS) {
    for (const raw of forms) {
      const form = String(raw || "").trim();
      if (!form) continue;
      if (!map.has(form)) map.set(form, id);
    }
  }
  return map;
})();

/**
 * Persian light stemmer. Ordered suffix stripping (longest first), two
 * bounded passes so clitic chains resolve («سفارشاتم» → «سفارشات» →
 * «سفارش»). Guards keep it honest: a strip is only applied when the
 * remaining stem keeps a useful length — ≥3 for grammar suffixes, ≥4 for
 * the risky Arabic-style plurals («ات»/«ان») so «ایران»/«ساعات» are never
 * mangled. Pure function, deterministic, no dictionary needed.
 */
// Grammar suffixes strip in both passes. Possessive clitics (م/ش/تون) are
// PASS-1 ONLY and need a ≥6-char token: they attach to whole noun forms,
// never to stems, and the length guard protects real words that legitimately
// end in the same letters («سفارش», «گزارش», «مقام», «توتون») while still
// resolving the common colloquial possessives («قیمتش» → «قیمت»,
// «سفارشاتم» → «سفارش», «ساعتتون» → «ساعت»).
const SUFFIXES_3 = [
  "ترین", "هایشان", "هایمان", "هایتان", "هایم", "هایت", "هایش", "های",
  "ها", "ی",
];
const CLITICS_3 = ["م", "ش", "تون"];
const SUFFIXES_4 = ["ات", "ان"];

function stripSuffixes(token) {
  let t = token;
  for (let pass = 0; pass < 2; pass += 1) {
    for (const suffix of SUFFIXES_3) {
      if (t.endsWith(suffix) && t.length - suffix.length >= 3) {
        t = t.slice(0, t.length - suffix.length);
      }
    }
    // Possessive clitics, first pass only, long tokens only.
    if (pass === 0 && t.length >= 6) {
      for (const suffix of CLITICS_3) {
        if (t.endsWith(suffix) && t.length - suffix.length >= 3) {
          t = t.slice(0, t.length - suffix.length);
        }
      }
    }
    for (const suffix of SUFFIXES_4) {
      if (t.endsWith(suffix) && t.length - suffix.length >= 4) {
        t = t.slice(0, t.length - suffix.length);
      }
    }
  }
  return t;
}

export function stemPersian(token) {
  const t = String(token || "");
  const stem = stripSuffixes(t);
  return stem && stem !== t ? stem : "";
}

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
    // Light stem as a weaker word-level gram: «کاری»/«کار», «قیمتی»/
    // «قیمت» share mass even outside the concept map.
    const stem = stemPersian(token);
    if (stem) addGram(stem, STEM_WEIGHT);
    // Concept space: the token or its stem maps to a semantic field, and
    // the field's gram is what different surface forms of the SAME intent
    // share across question and knowledge row.
    const concept = CONCEPT_MAP.get(token) || (stem && CONCEPT_MAP.get(stem));
    if (concept) addGram(`c:${concept}`, CONCEPT_WEIGHT);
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
