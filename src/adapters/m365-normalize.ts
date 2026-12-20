/**
 * Maps Microsoft Graph message JSON to the provider-neutral model. Everything in a Graph response is
 * untrusted: shapes are checked, text is cleaned, bodies are capped and HTML is reduced to text by a
 * linear scanner (no regular expressions with nested repetition). Attachments are metadata only.
 */
import { AdapterError } from "./errors.js";
import { isSafeGraphId } from "./m365-query.js";
import { decodeBase64Bounded } from "../attachments/limits.js";
import { assertBodyWithinLimit } from "./read.js";
import type { Address, AttachmentContent, AttachmentMeta, Message, MessageSummary } from "./types.js";

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bad(): AdapterError {
  return new AdapterError("provider_error");
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Single-line text: control characters become spaces, whitespace collapses, bounded length. */
export function cleanLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const text = value
    .slice(0, max * 4)
    .replace(LONE_SURROGATE, "�")
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max) : text;
}

/** Multi-line text: line endings become `\n`, other control characters are removed. */
export function cleanMultiline(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(LONE_SURROGATE, "�")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, "");
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["copy", "©"],
  ["reg", "®"],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["lsquo", "‘"],
  ["rsquo", "’"],
  ["ldquo", "“"],
  ["rdquo", "”"],
  ["euro", "€"],
]);

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,31});/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isInteger(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      if (code === 0x09 || code === 0x0a || code === 0x20) return " ";
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return " ";
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES.get(body) ?? whole;
  });
}

const SKIPPED_ELEMENTS: ReadonlySet<string> = new Set(["script", "style", "head", "template"]);
const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  "address", "article", "aside", "blockquote", "br", "dd", "div", "dl", "dt", "fieldset", "figure", "footer",
  "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
  "table", "tbody", "tfoot", "thead", "tr", "ul",
]);

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const isLetter = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z]$/.test(c);

/** Reduces untrusted HTML to plain text. Never executes or interprets anything; single pass over the input. */
export function htmlToText(html: string): string {
  const lower = asciiLower(html);
  const n = html.length;
  const out: string[] = [];
  let i = 0;

  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(decodeEntities(html.slice(i)));
      break;
    }
    if (lt > i) out.push(decodeEntities(html.slice(i, lt)));

    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const next = html[lt + 1];
    if (next === "!" || next === "?") {
      const end = html.indexOf(">", lt);
      i = end === -1 ? n : end + 1;
      continue;
    }
    const closing = next === "/";
    if (!closing && !isLetter(next)) {
      out.push("<");
      i = lt + 1;
      continue;
    }

    let j = lt + (closing ? 2 : 1);
    const nameStart = j;
    while (j < n && /[A-Za-z0-9:-]/.test(html[j] ?? "")) j += 1;
    const name = lower.slice(nameStart, j);

    // Find the end of the tag. A quote only opens a value right after `=`.
    let quote: string | undefined;
    let lastSignificant = "";
    let end = -1;
    for (let k = j; k < n; k += 1) {
      const ch = html[k] ?? "";
      if (quote !== undefined) {
        if (ch === quote) quote = undefined;
        continue;
      }
      if ((ch === '"' || ch === "'") && lastSignificant === "=") {
        quote = ch;
        continue;
      }
      if (ch === ">") {
        end = k;
        break;
      }
      if (!/\s/.test(ch)) lastSignificant = ch;
    }
    if (end === -1) break; // unterminated tag: drop the rest

    i = end + 1;
    if (!closing && SKIPPED_ELEMENTS.has(name)) {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      const closeEnd = html.indexOf(">", close);
      i = closeEnd === -1 ? n : closeEnd + 1;
    } else if (BLOCK_ELEMENTS.has(name)) {
      out.push("\n");
    } else if (name === "td" || name === "th") {
      out.push(" ");
    }
  }

  return cleanMultiline(out.join(""))
    .replace(/[ \t\f\v ]+/g, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---------------------------------------------------------------------------
// Addresses, dates, attachments
// ---------------------------------------------------------------------------

const EMAIL = /^[^\s@<>"(),:;\\]{1,128}@[^\s@<>"(),:;\\]{1,255}$/;

function toAddress(raw: unknown): Address | undefined {
  if (!isRecord(raw) || !isRecord(raw.emailAddress)) return undefined;
  const email = typeof raw.emailAddress.address === "string" ? raw.emailAddress.address.trim() : "";
  if (email.length > 320 || !EMAIL.test(email)) return undefined;
  const name = cleanLine(raw.emailAddress.name, 256);
  return name === "" ? { email } : { name, email };
}

function toAddresses(raw: unknown): Address[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw bad();
  const out: Address[] = [];
  for (const item of raw) {
    const address = toAddress(item);
    if (address !== undefined) out.push(address);
  }
  return out;
}

function toIsoDate(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 64) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;

export function toAttachment(raw: unknown): AttachmentMeta | undefined {
  if (!isRecord(raw) || !isSafeGraphId(raw.id)) return undefined;
  const name = cleanLine(raw.name, 255).replace(/[\\/]/g, "_");
  const mime = typeof raw.contentType === "string" ? raw.contentType.trim().toLowerCase() : "";
  const size = typeof raw.size === "number" && Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : 0;
  return {
    attachmentId: raw.id,
    filename: name === "" || /^\.+$/.test(name) ? "attachment" : name,
    mimeType: MIME_TYPE.test(mime) ? mime : "application/octet-stream",
    sizeBytes: size,
    isInline: raw.isInline === true,
  };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** `<account_id>:<provider_id>`. Inlined rather than imported from index.ts, which imports the adapters. */
function joinId(accountId: string, providerId: string): string {
  return `${accountId}:${providerId}`;
}

const SNIPPET_CHARS = 255;

/** Summary of one Graph message object. A malformed object fails the whole call with `provider_error`. */
export function toSummary(accountId: string, raw: unknown, idOverride?: string): MessageSummary {
  if (!isRecord(raw)) throw bad();
  const providerId = idOverride ?? raw.id;
  if (!isSafeGraphId(providerId)) throw bad();
  const date = toIsoDate(raw.receivedDateTime) ?? toIsoDate(raw.sentDateTime) ?? toIsoDate(raw.createdDateTime);
  if (date === undefined) throw bad();

  const from = toAddress(raw.from);
  const summary: MessageSummary = {
    messageId: joinId(accountId, providerId),
    accountId,
    to: toAddresses(raw.toRecipients),
    date,
    subject: cleanLine(raw.subject, 1000),
    snippet: cleanLine(raw.bodyPreview, SNIPPET_CHARS),
    hasAttachment: raw.hasAttachments === true,
    untrusted: true,
  };
  if (isSafeGraphId(raw.conversationId)) summary.threadId = raw.conversationId;
  if (isSafeGraphId(raw.parentFolderId)) summary.folder = raw.parentFolderId;
  if (from !== undefined) summary.from = from;
  return summary;
}

/** Normalized summaries of a Graph collection page. More items than were requested is an unusable response. */
export function toSummaries(accountId: string, value: unknown, limit: number): MessageSummary[] {
  if (!Array.isArray(value) || value.length > limit) throw bad();
  return value.map((item) => toSummary(accountId, item));
}

export function toFullMessage(accountId: string, raw: unknown, requestedId: string): Message {
  if (!isRecord(raw)) throw bad();
  const summary = toSummary(accountId, raw, requestedId);

  let bodyText = "";
  let bodyHtml: string | undefined;
  if (raw.body !== undefined && raw.body !== null) {
    if (!isRecord(raw.body) || (raw.body.content !== undefined && typeof raw.body.content !== "string")) throw bad();
    const content = typeof raw.body.content === "string" ? raw.body.content : "";
    const isHtml = typeof raw.body.contentType === "string" && raw.body.contentType.toLowerCase() === "html";
    // Reject before any processing: both representations are capped, never truncated.
    assertBodyWithinLimit(content);
    if (isHtml) {
      bodyHtml = content;
      bodyText = htmlToText(content);
    } else {
      bodyText = cleanMultiline(content);
    }
    assertBodyWithinLimit(bodyText);
  }

  const attachmentsRaw = raw.attachments;
  if (attachmentsRaw !== undefined && attachmentsRaw !== null && !Array.isArray(attachmentsRaw)) throw bad();
  const attachments: AttachmentMeta[] = [];
  for (const item of attachmentsRaw ?? []) {
    const meta = toAttachment(item);
    if (meta !== undefined) attachments.push(meta);
  }

  const flag = isRecord(raw.flag) ? raw.flag : undefined;
  const message: Message = {
    ...summary,
    hasAttachment: summary.hasAttachment || attachments.length > 0,
    cc: toAddresses(raw.ccRecipients),
    bodyText,
    attachments,
    flags: { read: raw.isRead === true, flagged: flag?.flagStatus === "flagged" },
  };
  if (bodyHtml !== undefined) message.bodyHtml = bodyHtml;
  return message;
}

export function isRead(raw: unknown): boolean {
  return isRecord(raw) && raw.isRead === true;
}

// ---------------------------------------------------------------------------
// Attachment content
// ---------------------------------------------------------------------------

const FILE_ATTACHMENT = "#microsoft.graph.fileAttachment";

/**
 * One Graph attachment response as file content. Only a plain file attachment qualifies: embedded items
 * (`itemAttachment`) and cloud links (`referenceAttachment`) are `unsupported_content`, and a response
 * that is not an attachment object, or is a different attachment than requested, is a `provider_error`.
 * Graph's `size` is not used: it can differ from the content length, so the decoded size is what counts,
 * checked strictly against `maxBytes`.
 */
export function toFileAttachmentContent(raw: unknown, requestedAttachmentId: string, maxBytes: number): AttachmentContent {
  if (!isRecord(raw)) throw bad();
  const type = raw["@odata.type"];
  if (typeof type !== "string" || !type.startsWith("#microsoft.graph.")) throw bad();
  if (type !== FILE_ATTACHMENT) throw new AdapterError("unsupported_content");
  if (raw.id !== requestedAttachmentId) throw bad();
  const meta = toAttachment(raw);
  if (meta === undefined) throw bad();

  const bytes = decodeBase64Bounded(raw.contentBytes, "base64", maxBytes);
  return { meta: { ...meta, sizeBytes: bytes.length }, bytes };
}
