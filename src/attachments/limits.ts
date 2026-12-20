/**
 * Size limits and strict base64 decoding for attachment reads.
 *
 * Providers deliver attachment bytes inside a JSON document (Gmail `data`, Graph `contentBytes`), so
 * the bytes arrive base64-encoded: about 4/3 of the decoded size plus the surrounding JSON. The stream
 * cap handed to the bounded GET must include that overhead, and the decoded size is then checked
 * strictly against the caller's `maxBytes`. Nothing here performs I/O or logs.
 */
import { AdapterError } from "../adapters/errors.js";

/** Largest decoded attachment any read may return, and the hard download cap of text mode. */
export const MAX_ATTACHMENT_BYTES = 2_000_000;
/** Default `max_bytes` of the tool. */
export const DEFAULT_MAX_BYTES = 200_000;
/** Room for the JSON around the base64 value: ids, names, types, sizes and escaping of those. */
export const ATTACHMENT_JSON_OVERHEAD_BYTES = 16 * 1024;

/** A usable `maxBytes`: an integer from 1 to MAX_ATTACHMENT_BYTES. Missing means the maximum. Anything else is a `provider_error`. */
export function resolveMaxBytes(value?: number): number {
  if (value === undefined) return MAX_ATTACHMENT_BYTES;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_ATTACHMENT_BYTES) throw new AdapterError("provider_error");
  return value;
}

/** Length of the padded base64 form of `decodedBytes` bytes. */
function base64Length(decodedBytes: number): number {
  return Math.ceil(decodedBytes / 3) * 4;
}

/**
 * Stream cap for the provider JSON that carries at most `maxBytes` decoded bytes: the padded base64 of
 * `maxBytes` plus the JSON overhead. A provider that JSON-escapes base64 characters would exceed it and
 * be refused as `too_large`: the read fails closed instead of buffering more.
 */
export function attachmentJsonLimit(maxBytes: number): number {
  return base64Length(maxBytes) + ATTACHMENT_JSON_OVERHEAD_BYTES;
}

export type Base64Alphabet = "base64" | "base64url";

const PATTERNS: Readonly<Record<Base64Alphabet, RegExp>> = {
  base64: /^[A-Za-z0-9+/]*={0,2}$/,
  base64url: /^[A-Za-z0-9_-]*={0,2}$/,
};

/**
 * Strictly decodes base64 text from a provider to at most `maxBytes` bytes.
 *
 * - The size is derived from the text length and checked before any buffer is allocated: more than
 *   `maxBytes` decoded bytes is `too_large`.
 * - Only the given alphabet is accepted, with optional correct `=` padding. Whitespace, mixed alphabets,
 *   impossible lengths and anything else is a `provider_error`.
 */
export function decodeBase64Bounded(data: unknown, alphabet: Base64Alphabet, maxBytes: number): Buffer {
  if (typeof data !== "string") throw new AdapterError("provider_error");
  // Cheap bound first, so an oversized value is not even scanned.
  if (data.length > base64Length(maxBytes)) throw new AdapterError("too_large");
  if (!PATTERNS[alphabet].test(data)) throw new AdapterError("provider_error");

  const body = data.replace(/=+$/, "");
  const padding = data.length - body.length;
  const remainder = body.length % 4;
  if (remainder === 1 || (padding > 0 && padding !== (4 - remainder) % 4)) throw new AdapterError("provider_error");

  const decodedLength = Math.floor((body.length * 3) / 4);
  if (decodedLength > maxBytes) throw new AdapterError("too_large");
  const bytes = Buffer.from(body, alphabet);
  if (bytes.length !== decodedLength) throw new AdapterError("provider_error");
  return bytes;
}
