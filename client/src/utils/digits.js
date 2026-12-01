/**
 * Digit helpers for the national-ID (کد ملی) account rule (1.8.0).
 *
 * Regular users register and log in with their 10-digit national ID as the
 * account identifier. Users on a Persian keyboard may type Eastern Arabic
 * (Persian ۰-۹) or Arabic-Indic (٠-٩) digits — both normalize to ASCII so
 * the same account is always reached and stored.
 */

const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";
const ARABIC_INDIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";

export function normalizePersianDigits(value) {
  return String(value ?? "")
    .replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC_DIGITS.indexOf(d)));
}

// 10 ASCII digits; the obviously-invalid all-same numbers (0000000000,
// 1111111111, ...) are rejected — no real national ID looks like that.
export const NATIONAL_ID_PATTERN = "[0-9]{10}";
export const NATIONAL_ID_REGEX = /^[0-9]{10}$/;
export const isAllSameDigits = (value) => /^([0-9])\1{9}$/.test(String(value || ""));

export function isValidNationalId(value) {
  return NATIONAL_ID_REGEX.test(normalizePersianDigits(value)) && !isAllSameDigits(value);
}
