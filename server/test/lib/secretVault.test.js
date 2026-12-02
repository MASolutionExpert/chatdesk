import { describe, expect, test, afterEach } from "vitest";
import {
  decryptSecretText,
  encryptSecretText,
  isVaultEncrypted,
} from "../../lib/secretVault.js";

// lib/secretVault.js (review S12): AES-256-GCM at-rest encryption for the
// ticket-AI BYOK key, under the deployment's STORAGE_ENCRYPTION_KEY.

const PREV = process.env.STORAGE_ENCRYPTION_KEY;

afterEach(() => {
  if (PREV === undefined) delete process.env.STORAGE_ENCRYPTION_KEY;
  else process.env.STORAGE_ENCRYPTION_KEY = PREV;
});

describe("secretVault", () => {
  test("roundtrips a secret under a master key, with a fresh IV per call", () => {
    process.env.STORAGE_ENCRYPTION_KEY = "unit-master-key";
    const enc1 = encryptSecretText("sk-secret-abc");
    const enc2 = encryptSecretText("sk-secret-abc");
    expect(isVaultEncrypted(enc1)).toBe(true);
    expect(enc1).not.toBe(enc2); // random IV per call
    expect(enc1).not.toContain("sk-secret-abc");
    expect(decryptSecretText(enc1)).toBe("sk-secret-abc");
    expect(decryptSecretText(enc2)).toBe("sk-secret-abc");
  });

  test("legacy plaintext passes through untouched", () => {
    process.env.STORAGE_ENCRYPTION_KEY = "unit-master-key";
    expect(decryptSecretText("sk-legacy-plain")).toBe("sk-legacy-plain");
    expect(isVaultEncrypted("sk-legacy-plain")).toBe(false);
    expect(decryptSecretText("")).toBe("");
    expect(decryptSecretText(null)).toBe("");
  });

  test("no master key → encrypt returns null (caller keeps plaintext), decrypt yields passthrough for plaintext", () => {
    delete process.env.STORAGE_ENCRYPTION_KEY;
    expect(encryptSecretText("sk-no-key")).toBeNull();
    expect(decryptSecretText("sk-plain")).toBe("sk-plain");
  });

  test("a corrupted/foreign-key ciphertext degrades to an empty string", () => {
    process.env.STORAGE_ENCRYPTION_KEY = "key-one";
    const enc = encryptSecretText("sk-one");
    process.env.STORAGE_ENCRYPTION_KEY = "key-two";
    expect(decryptSecretText(enc)).toBe("");
    expect(decryptSecretText("enc-v1:bogus:bogus:bogus")).toBe("");
  });
});
