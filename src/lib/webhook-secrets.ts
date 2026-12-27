import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const SECRET_PREFIX = "enc:v1:";

/**
 * Length of the GCM authentication tag, in bytes.
 *
 * Stated to both cipher calls rather than left to the default. Node accepts
 * any tag from 4 to 16 bytes when the length is not given, so a forged
 * 4-byte tag would verify once in 2^32 attempts instead of once in 2^128.
 * The encrypted-format check already pins the tag to 32 hex characters, so
 * a short tag is refused before it reaches the cipher; this keeps the
 * guarantee at the crypto layer, where it does not depend on that regex.
 */
const TAG_BYTES = 16;

export function isValidWebhookEncryptionKey(value: string): boolean {
  const key = Buffer.from(value, "base64");
  return key.length === 32 && key.toString("base64") === value;
}

export function parseWebhookEncryptionKey(value: string): Buffer {
  if (!isValidWebhookEncryptionKey(value)) {
    throw new Error("WEBHOOK_ENCRYPTION_KEY must be a base64-encoded 32-byte key");
  }
  return Buffer.from(value, "base64");
}

export function isEncryptedWebhookSecret(value: string): boolean {
  return /^enc:v1:[\da-f]{24}:[\da-f]{32}:[\da-f]*$/i.test(value);
}

export function encryptWebhookSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return `${SECRET_PREFIX}${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ciphertext.toString("hex")}`;
}

export function decryptWebhookSecret(encrypted: string, key: Buffer): string {
  if (!isEncryptedWebhookSecret(encrypted)) {
    throw new Error("webhook secret has an invalid encrypted format");
  }
  const [ivHex, tagHex, ciphertextHex] = encrypted.slice(SECRET_PREFIX.length).split(":");
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex!, "hex"), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(Buffer.from(tagHex!, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertextHex!, "hex")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw new Error("webhook secret decryption failed; verify WEBHOOK_ENCRYPTION_KEY");
  }
}
