/**
 * Gmail response parsing: headers, addresses and the MIME payload tree.
 *
 * Everything here treats the provider JSON as untrusted `unknown` and every string in it as attacker
 * controlled. Nothing performs I/O, nothing is logged, and no attachment bytes are ever read: only
 * metadata is collected. Text and HTML bodies are decoded with strict size budgets.
 */
import { AdapterError } from "./errors.js";
import { MAX_BODY_CHARS, assertBodyWithinLimit } from "./read.js";
import type { Address, AttachmentMeta } from "./types.js";

const MAX_PARTS = 500;
const MAX_DEPTH = 20;
const MAX_ADDRESSES = 100;
const MAX_NAME_CHARS = 200;
const MAX_EMAIL_CHARS = 320;
const MAX_FILENAME_CHARS = 255;
/** Largest decoded byte size of one body representation: MAX_BODY_CHARS characters at 4 bytes each. */
const MAX_BODY_BYTES = MAX_BODY_CHARS * 4;

const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Reserve versioned handles exclusively for MailBridge. Never accept them as Gmail path segments. */
export function isRawAttachmentId(id: string): boolean {
  return /^[A-Za-z0-9_.=~+-]{1,2048}$/.test(id) && id !== "." && id !== ".." && !/^mb[0-9]+\./i.test(id);
}
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/;
const BASE64URL = /^[A-Za-z0-9_-]*={0,2}$/;

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Controls and line breaks become spaces, whitespace is collapsed, the result is cut to `max` characters. */
export function plainText(value: string, max: number): string {
  return value.replace(CONTROLS, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const ENCODED_WORD = /=\?([^?\s]{1,60})\?([bBqQ])\?([^?\s]*)\?=/g;
const ENCODED_WORD_GAP = /(=\?[^?\s]{1,60}\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]{1,60}\?[bBqQ]\?[^?\s]*\?=)/g;

function decodeBytes(bytes: Uint8Array, charset: string): string {
  const label = charset.replace(/\*.*$/, "").trim().toLowerCase();
  const name = /^[a-z0-9_.:-]{1,40}$/.test(label) ? label : "utf-8";
  try {
    return new TextDecoder(name).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** Decodes RFC 2047 encoded words ("=?UTF-8?B?...?="). Text without encoded words is returned unchanged. */
export function decodeMimeWords(value: string): string {
  if (!value.includes("=?")) return value;
  return value.replace(ENCODED_WORD_GAP, "$1").replace(ENCODED_WORD, (whole, charset: string, enc: string, data: string) => {
    try {
      if (enc.toUpperCase() === "B") {
        return decodeBytes(Buffer.from(data, "base64"), charset);
      }
      const bytes: number[] = [];
      const source = data.replace(/_/g, " ");
      for (let i = 0; i < source.length; i++) {
        const c = source.charCodeAt(i);
        const hex = c === 0x3d ? /^[0-9a-fA-F]{2}$/.test(source.slice(i + 1, i + 3)) : false;
        if (hex) {
          bytes.push(parseInt(source.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(c & 0xff);
        }
      }
      return decodeBytes(Uint8Array.from(bytes), charset);
    } catch {
      return whole;
    }
  });
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Decodes the common named and numeric HTML entities in one pass (no double decoding). */
export function decodeHtmlEntities(value: string): string {
  if (!value.includes("&")) return value;
  return value.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|nbsp);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\ufffd";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

const BLOCK_TAGS = new Set([
  "br", "p", "div", "tr", "li", "ul", "ol", "table", "blockquote", "hr", "section", "article", "header",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "address", "dl", "dt", "dd",
]);

/**
 * Minimal, linear-time HTML to text conversion for messages that have no text/plain part.
 * Tags are dropped, script and style content is removed, block tags become line breaks. Not a sanitizer:
 * the result is still untrusted text.
 */
export function htmlToText(html: string): string {
  const out: string[] = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt));
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      out.push(" ");
      continue;
    }
    const tag = /^<(\/?)([A-Za-z][A-Za-z0-9-]*)/.exec(html.slice(lt, lt + 40));
    if (tag === null) {
      out.push("<");
      i = lt + 1;
      continue;
    }
    const name = (tag[2] ?? "").toLowerCase();
    const gt = html.indexOf(">", lt + tag[0].length);
    if (gt === -1) break;
    i = gt + 1;
    if (tag[1] === "" && (name === "script" || name === "style")) {
      const closer = new RegExp(`</${name}\\b`, "gi");
      closer.lastIndex = i;
      const found = closer.exec(html);
      if (found === null) break;
      const end = html.indexOf(">", found.index);
      i = end === -1 ? n : end + 1;
      out.push(" ");
    } else if (BLOCK_TAGS.has(name)) {
      out.push("\n");
    } else if (name === "td" || name === "th") {
      out.push(" ");
    }
  }
  return decodeHtmlEntities(out.join(""))
    .replace(CONTROLS, (c) => (c === "\n" || c === "\t" ? c : " "))
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Headers and addresses
// ---------------------------------------------------------------------------

/** Lower-cased header name to value; the first occurrence wins. Malformed entries are ignored. */
export function readHeaders(part: Record<string, unknown>): Map<string, string> {
  const headers = new Map<string, string>();
  if (!Array.isArray(part.headers)) return headers;
  for (const entry of part.headers as unknown[]) {
    const h = asRecord(entry);
    if (h === undefined || typeof h.name !== "string" || typeof h.value !== "string") continue;
    const key = h.name.toLowerCase();
    if (!headers.has(key)) headers.set(key, h.value);
  }
  return headers;
}

const EMAIL_LOCAL = /^[^\s<>()[\]\\,;:"@]{1,64}$/;
const EMAIL_DOMAIN = /^[^\s<>()[\]\\,;:"@]{1,253}$/;

function unquote(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string;
    if (c === "\\" && i + 1 < value.length) out += value[++i];
    else if (c !== '"') out += c;
  }
  return out;
}

function validEmail(raw: string): string | undefined {
  const email = raw.trim().toLowerCase();
  if (email.length > MAX_EMAIL_CHARS) return undefined;
  const at = email.indexOf("@");
  if (at < 1) return undefined;
  return EMAIL_LOCAL.test(email.slice(0, at)) && EMAIL_DOMAIN.test(email.slice(at + 1)) ? email : undefined;
}

/** Splits an address list at top-level commas, dropping group names and group terminators. */
function splitMailboxes(value: string): string[] {
  const segments: string[] = [];
  let cur = "";
  let inQuote = false;
  let inAngle = false;
  let comment = 0;
  for (let i = 0; i < value.length && segments.length < MAX_ADDRESSES; i++) {
    const c = value[i] as string;
    if (inQuote || comment > 0) {
      cur += c;
      if (c === "\\" && i + 1 < value.length) cur += value[++i];
      else if (inQuote && c === '"') inQuote = false;
      else if (comment > 0 && c === "(") comment++;
      else if (comment > 0 && c === ")") comment--;
    } else if (inAngle) {
      cur += c;
      if (c === ">") inAngle = false;
    } else if (c === '"') {
      inQuote = true;
      cur += c;
    } else if (c === "(") {
      comment = 1;
      cur += c;
    } else if (c === "<") {
      inAngle = true;
      cur += c;
    } else if (c === "," || c === ";") {
      segments.push(cur);
      cur = "";
    } else if (c === ":") {
      cur = ""; // "Group name:" prefix
    } else {
      cur += c;
    }
  }
  if (segments.length < MAX_ADDRESSES) segments.push(cur);
  return segments;
}

function parseMailbox(segment: string): Address | undefined {
  let display = "";
  let comments = "";
  let angle: string | undefined;
  let inQuote = false;
  let inAngle = false;
  let comment = 0;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] as string;
    if (inQuote) {
      display += c;
      if (c === "\\" && i + 1 < segment.length) display += segment[++i];
      else if (c === '"') inQuote = false;
    } else if (comment > 0) {
      if (c === "\\" && i + 1 < segment.length) comments += segment[++i];
      else if (c === "(") comment++;
      else if (c === ")") comment--;
      else comments += c;
    } else if (inAngle) {
      if (c === ">") inAngle = false;
      else angle = (angle ?? "") + c;
    } else if (c === '"') {
      inQuote = true;
      display += c;
    } else if (c === "(") {
      comment = 1;
    } else if (c === "<") {
      inAngle = true;
      angle = "";
    } else {
      display += c;
    }
  }
  if (inQuote || inAngle || comment > 0) return undefined; // unterminated quote, angle address or comment
  const email = validEmail(angle ?? display);
  if (email === undefined) return undefined;
  const rawName = angle === undefined ? comments : display;
  const name = plainText(decodeMimeWords(unquote(rawName)), MAX_NAME_CHARS);
  return name === "" ? { email } : { name, email };
}

/** Parses an RFC 5322 address list. Entries that do not contain a usable address are dropped. */
export function parseAddressList(value: string | undefined): Address[] {
  if (value === undefined) return [];
  const out: Address[] = [];
  for (const segment of splitMailboxes(value)) {
    const address = parseMailbox(segment);
    if (address !== undefined) out.push(address);
  }
  return out;
}

// ---------------------------------------------------------------------------
// MIME payload
// ---------------------------------------------------------------------------

interface GmailAttachment {
  partId: string | undefined;
  rawId: string;
  meta: Omit<AttachmentMeta, "attachmentId">;
}

export interface PayloadContent {
  /** Decoded text/plain parts, joined. Undefined when the message has none. */
  text?: string;
  /** Decoded text/html parts, joined. Undefined when the message has none. */
  html?: string;
  attachments: GmailAttachment[];
}

interface WalkState {
  withBodies: boolean;
  parts: number;
  partIds: Set<string>;
  rawIds: Set<string>;
  text: string[];
  html: string[];
  textBytes: number;
  htmlBytes: number;
  attachments: GmailAttachment[];
}

function mimeTypeOf(part: Record<string, unknown>, headers: Map<string, string>): string {
  const fromHeader = (headers.get("content-type") ?? "").split(";")[0] ?? "";
  const raw = typeof part.mimeType === "string" && part.mimeType !== "" ? part.mimeType : fromHeader;
  const type = raw.trim().toLowerCase();
  return MIME_TYPE.test(type) ? type : "application/octet-stream";
}

function charsetOf(headers: Map<string, string>): string {
  const m = /;\s*charset\s*=\s*(?:"([^"]{1,60})"|([^\s;]{1,60}))/i.exec(headers.get("content-type") ?? "");
  return m?.[1] ?? m?.[2] ?? "utf-8";
}

function safeFilename(value: unknown): string {
  if (typeof value !== "string") return "attachment";
  const decoded = plainText(decodeMimeWords(value), 4 * MAX_FILENAME_CHARS);
  const base = decoded.slice(Math.max(decoded.lastIndexOf("/"), decoded.lastIndexOf("\\")) + 1).trim();
  return base === "" || base === "." || base === ".." ? "attachment" : base.slice(0, MAX_FILENAME_CHARS);
}

function addAttachment(
  state: WalkState,
  part: Record<string, unknown>,
  partId: string | undefined,
  body: Record<string, unknown>,
  headers: Map<string, string>,
  mimeType: string,
  disposition: string,
): void {
  // Attachments Gmail returns without an ID cannot be fetched later, so they are not listed.
  if (body.attachmentId === undefined) return;
  if (typeof body.attachmentId !== "string" || !isRawAttachmentId(body.attachmentId)) throw new AdapterError("provider_error");
  const size = body.size;
  state.attachments.push({
    partId,
    rawId: body.attachmentId,
    meta: {
      filename: safeFilename(part.filename),
      mimeType,
      sizeBytes: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : 0,
      isInline: disposition.startsWith("inline") || (headers.has("content-id") && !disposition.startsWith("attachment")),
    },
  });
}

function addBody(state: WalkState, body: Record<string, unknown>, headers: Map<string, string>, isHtml: boolean): void {
  if (typeof body.attachmentId === "string") throw new AdapterError("too_large"); // body not delivered inline
  if (body.data === undefined) return;
  if (typeof body.data !== "string") throw new AdapterError("provider_error");
  const data = body.data;
  if (!BASE64URL.test(data)) throw new AdapterError("provider_error");
  // Budget check before decoding, so an oversized body is never turned into a huge string.
  const bytes = Math.floor((data.length * 3) / 4);
  if (isHtml) {
    state.htmlBytes += bytes;
    if (state.htmlBytes > MAX_BODY_BYTES) throw new AdapterError("too_large");
  } else {
    state.textBytes += bytes;
    if (state.textBytes > MAX_BODY_BYTES) throw new AdapterError("too_large");
  }
  const text = decodeBytes(Buffer.from(data, "base64url"), charsetOf(headers))
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "");
  (isHtml ? state.html : state.text).push(text);
}

function walk(raw: unknown, depth: number, state: WalkState, collect = true): void {
  const part = asRecord(raw);
  if (part === undefined || depth > MAX_DEPTH || ++state.parts > MAX_PARTS) throw new AdapterError("provider_error");
  const { partId } = part;
  if (partId !== undefined) {
    if (
      typeof partId !== "string" || partId.length > 128 ||
      (partId === "" ? depth !== 0 : !/^[0-9]+(?:\.[0-9]+)*$/.test(partId)) ||
      state.partIds.has(partId)
    ) throw new AdapterError("provider_error");
    state.partIds.add(partId);
  }
  const body = asRecord(part.body) ?? {};
  if (typeof body.attachmentId === "string") {
    if (state.rawIds.has(body.attachmentId)) throw new AdapterError("provider_error");
    state.rawIds.add(body.attachmentId);
  }
  const headers = readHeaders(part);
  const mimeType = mimeTypeOf(part, headers);
  const multipart = mimeType.startsWith("multipart/");
  // Check identity even under attached messages, without exposing their bodies or files.
  if (Array.isArray(part.parts)) {
    for (const child of part.parts as unknown[]) walk(child, depth + 1, state, collect && multipart);
  }
  if (!collect || multipart) return;

  const disposition = (headers.get("content-disposition") ?? "").trim().toLowerCase();
  const hasFilename = typeof part.filename === "string" && part.filename !== "";
  // An attached message (message/rfc822) is an attachment; its inner parts are never read as the body.
  if (hasFilename || disposition.startsWith("attachment") || mimeType === "message/rfc822") {
    addAttachment(state, part, partId, body, headers, mimeType, disposition);
    return;
  }
  if (mimeType === "text/plain" || mimeType === "text/html") {
    if (state.withBodies) addBody(state, body, headers, mimeType === "text/html");
    return;
  }
  // Other leaf parts that Gmail stores out of line (for example inline images without a file name).
  if (body.attachmentId !== undefined) addAttachment(state, part, partId, body, headers, mimeType, disposition);
}

/**
 * Walks a Gmail `payload` tree. With `withBodies` false (metadata responses) only attachment metadata is
 * collected. Text and HTML are each capped at MAX_BODY_CHARS and rejected with `too_large` above it.
 * Never decodes or fetches attachment content.
 */
export function readPayload(payload: unknown, withBodies: boolean): PayloadContent {
  const state: WalkState = {
    withBodies, parts: 0, partIds: new Set(), rawIds: new Set(),
    text: [], html: [], textBytes: 0, htmlBytes: 0, attachments: [],
  };
  walk(payload, 0, state);

  const content: PayloadContent = { attachments: state.attachments };
  if (!withBodies) return content;

  if (state.text.length > 0) content.text = state.text.join("\n");
  if (state.html.length > 0) content.html = state.html.join("\n");
  if (content.html !== undefined) assertBodyWithinLimit(content.html);
  if (content.text === undefined && content.html !== undefined) content.text = htmlToText(content.html);
  if (content.text !== undefined) assertBodyWithinLimit(content.text);
  return content;
}
