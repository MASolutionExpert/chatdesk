/**
 * secretVault — symmetric encryption for SECRETS AT REST (review S12).
 *
 * Before this module the ticket-AI BYOK key sat as PLAINTEXT inside the
 * `ticket_ai_config` JSON in app_settings — anyone with database read access
 * (a SQL dump, a support query, a leaked backup) read the provider key
 * straight off the row. The same class of secret as STORAGE_ENCRYPTION_KEY,
 * which was already generated and persisted on every deployment by
 * ensureSystemSecrets — so that key is reused as the vault master key
 * (AES-256-GCM, sha256-derived, exactly like lib/storageEncryption.js).
 *
 * Storage format (text values):  enc-v1:<iv-b64>:<tag-b64>:<ciphertext-b64>
 *
 * Compatibility law:
 *   - a stored value WITHOUT the prefix is legacy PLAINTEXT and is returned
 *     as-is (existing deployments keep working; the key is re-encrypted on
 *     the next config save);
 *   - no master key available → encrypt() returns null and the caller
 *     stores plaintext (the pre-S12 behavior, never a broken provider);
 *   - a CORRUPTED/prefix-bearing value that fails to decrypt returns "" —
 *     the key is unrecoverable and the owner must re-enter it; silence
 *     would mask the loss.
 */

import crypto from "node:crypto";

const PREFIX = "enc-v1:";

function masterKey() {
  const raw = String(process.env.STORAGE_ENCRYPTION_KEY || "").trim();
  if (!raw) return null;
  return crypto.createHash("sha256").update(raw).digest();
}

export function isVaultEncrypted(value) {
  return typeof value === "string" && value.startsWith(PREFIX);
}

/** Encrypt a secret for storage; null when no master key (caller stores plaintext). */
export function encryptSecretText(plaintext) {
  const value = String(plaintext ?? "");
  if (!value) return null;
  const key = masterKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
}

/**
 * Decrypt a stored secret. Legacy plaintext (no prefix) passes through
 * unchanged; a prefix-bearing value that fails to decrypt yields "" (the
 * secret is gone — never pretend otherwise).
 */
export function decryptSecretText(stored) {
  const value = String(stored ?? "");
  if (!value) return "";
  if (!isVaultEncrypted(value)) return value; // legacy plaintext
  const key = masterKey();
  if (!key) return "";
  try {
    const [, ivB64, tagB64, dataB64] = value.split(":");
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(ivB64, "base64"),
    );
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    return "";
  }
}
