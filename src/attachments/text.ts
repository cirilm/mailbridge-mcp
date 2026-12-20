/**
 * Text mode: which attachments may be returned as text, and how they are decoded and cut.
 *
 * Only an explicit allow-list of text types is accepted, and only if the bytes are valid UTF-8 and
 * contain no NUL. Anything else (other charsets, UTF-16, binary labelled as text) is
 * `unsupported_content`: the caller can ask for base64 instead. The result is untrusted text.
 */
import { AdapterError } from "../adapters/errors.js";

/** Lower-case media types without parameters. HTML and XML are returned as source text, never rendered. */
const TEXT_TYPES: ReadonlySet<string> = new Set([
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "text/markdown",
  "text/x-markdown",
  "text/html",
  "text/xml",
  "text/calendar",
  "text/vcard",
  "text/x-vcard",
  "application/json",
  "application/xml",
]);

export function isTextMimeType(mimeType: string): boolean {
  return TEXT_TYPES.has(mimeType.split(";")[0]?.trim().toLowerCase() ?? "");
}

export interface ExtractedText {
  text: string;
  /** UTF-8 size of `text`. At most the requested limit. */
  textBytes: number;
  truncated: boolean;
}

/**
 * Decodes the whole attachment as strict UTF-8 (a byte-order mark is dropped), then keeps at most
 * `maxBytes` bytes of it, never cutting inside a character. The caller bounds the size of `bytes`.
 * Throws `unsupported_content` for invalid UTF-8 or NUL bytes.
 */
export function extractText(bytes: Uint8Array, maxBytes: number): ExtractedText {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AdapterError("unsupported_content");
  }
  if (decoded.includes("\u0000")) throw new AdapterError("unsupported_content");

  const encoded = Buffer.from(decoded, "utf8");
  if (encoded.length <= maxBytes) return { text: decoded, textBytes: encoded.length, truncated: false };

  // `encoded` is valid UTF-8, so a continuation byte (10xxxxxx) at the cut means the cut is inside a character.
  let end = maxBytes;
  while (end > 0 && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: encoded.subarray(0, end).toString("utf8"), textBytes: end, truncated: true };
}
