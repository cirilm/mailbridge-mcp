import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Per-account credential encryption (AES-256-GCM, envelope style).
 * Each record gets a fresh data key, encrypted with the master key.
 * Stored format (base64 JSON): { v, iv, tag, ct, kiv, ktag, kct }.
 */

const ALG = "aes-256-gcm";

function seal(key: Buffer, plaintext: Buffer, aad: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALG, key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ct };
}

function open(key: Buffer, iv: Buffer, tag: Buffer, ct: Buffer, aad: Buffer): Buffer {
  const decipher = createDecipheriv(ALG, key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function parseMasterKey(b64: string): Buffer {
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) throw new Error("MASTER_KEY must decode to exactly 32 bytes");
  return key;
}

/** `accountId` is bound as additional authenticated data, so a blob cannot be moved to another account. */
export function encryptCredentials(masterKey: Buffer, accountId: string, secret: object): string {
  const aad = Buffer.from(accountId, "utf8");
  const dataKey = randomBytes(32);
  const data = seal(dataKey, Buffer.from(JSON.stringify(secret), "utf8"), aad);
  const wrapped = seal(masterKey, dataKey, aad);
  const record = {
    v: 1,
    iv: data.iv.toString("base64"),
    tag: data.tag.toString("base64"),
    ct: data.ct.toString("base64"),
    kiv: wrapped.iv.toString("base64"),
    ktag: wrapped.tag.toString("base64"),
    kct: wrapped.ct.toString("base64"),
  };
  return Buffer.from(JSON.stringify(record), "utf8").toString("base64");
}

export function decryptCredentials<T = unknown>(masterKey: Buffer, accountId: string, blob: string): T {
  const r = JSON.parse(Buffer.from(blob, "base64").toString("utf8")) as Record<string, string | number>;
  if (r.v !== 1) throw new Error("Unsupported credential record version");
  const aad = Buffer.from(accountId, "utf8");
  const b = (k: string) => Buffer.from(String(r[k]), "base64");
  const dataKey = open(masterKey, b("kiv"), b("ktag"), b("kct"), aad);
  const plain = open(dataKey, b("iv"), b("tag"), b("ct"), aad);
  return JSON.parse(plain.toString("utf8")) as T;
}
