/**
 * Gmail search query construction.
 *
 * Every caller-supplied value ends up inside a double-quoted Gmail phrase, so it can never be read as
 * an operator, a group or a label scope. Dates become epoch seconds. Nothing here makes a request.
 */
import { AdapterError } from "./errors.js";
import type { SearchQuery } from "./types.js";

/** Longest accepted free-text query and structured value, in characters. Longer input is rejected, not cut. */
export const MAX_QUERY_CHARS = 512;
export const MAX_FIELD_CHARS = 256;
const MAX_QUERY_TERMS = 32;

/** Quote-like characters Gmail could treat as a phrase delimiter, plus backslash. Replaced by a space. */
const QUOTE_LIKE = /["\\\u00ab\u00bb\u201c\u201d\u201e\u201f\u2033\u2036\uff02]/g;
/** C0/C1 controls and Unicode line or paragraph separators. Replaced by a space. */
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const SYSTEM_LABELS: Readonly<Record<string, string>> = {
  inbox: "INBOX",
  sent: "SENT",
  draft: "DRAFT",
  drafts: "DRAFT",
  trash: "TRASH",
  spam: "SPAM",
  junk: "SPAM",
  starred: "STARRED",
  important: "IMPORTANT",
};

export interface GmailFilters {
  /** Value of the `q` parameter, absent when there is no filter. */
  q?: string;
  /** Value of the `labelIds` parameter (one label ID), when the folder maps to one. */
  labelId?: string;
  /** True when the folder is Trash or Spam, which Gmail leaves out unless asked. */
  includeSpamTrash: boolean;
}

function cleaned(value: string): string {
  return value.replace(CONTROLS, " ").replace(QUOTE_LIKE, " ").replace(/\s+/g, " ").trim();
}

/** Wraps a cleaned value in double quotes. Returns undefined for a value that is empty after cleaning. */
function phrase(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxChars) throw new AdapterError("provider_error");
  const text = cleaned(value);
  return text === "" ? undefined : `"${text}"`;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * ISO 8601 date or date-time to epoch seconds. A date or a date-time without an offset is UTC.
 * Anything else, an impossible calendar date, or a time before 1970 is rejected.
 */
export function toEpochSeconds(value: string): number {
  const m = typeof value === "string" ? ISO_DATE.exec(value.trim()) : null;
  if (m === null) throw new AdapterError("provider_error");
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(year, month - 1, day));
  // Date.parse rolls 30 February over to March, so check the calendar date ourselves.
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new AdapterError("provider_error");
  }
  const hasTime = m[4] !== undefined;
  const iso = hasTime ? `${value.trim()}${m[7] === undefined ? "Z" : ""}` : `${m[1]}-${m[2]}-${m[3]}T00:00:00Z`;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms) || ms < 0) throw new AdapterError("provider_error");
  return Math.floor(ms / 1000);
}

/** Free text: each whitespace-separated word becomes its own quoted phrase, so words are ANDed and literal. */
function freeText(value: string | undefined): string[] {
  if (value === undefined) return [];
  if (typeof value !== "string" || value.length > MAX_QUERY_CHARS) throw new AdapterError("provider_error");
  const words = cleaned(value).split(" ").filter((w) => w !== "");
  if (words.length > MAX_QUERY_TERMS) throw new AdapterError("provider_error");
  return words.map((w) => `"${w}"`);
}

/** Maps the folder to a system label ID, a custom label ID, or a quoted `label:` filter. */
function folderFilter(folder: string | undefined): { labelId?: string; term?: string } {
  if (folder === undefined) return {};
  if (typeof folder !== "string" || folder.length > MAX_FIELD_CHARS) throw new AdapterError("provider_error");
  const text = cleaned(folder);
  if (text === "") return {};
  const system = SYSTEM_LABELS[text.toLowerCase()];
  if (system !== undefined) return { labelId: system };
  if (/^Label_\d{1,20}$/.test(text)) return { labelId: text };
  return { term: `label:"${text}"` };
}

/** Builds the Gmail list parameters for a structured search. Throws `provider_error` for unusable input. */
export function buildGmailFilters(query: SearchQuery): GmailFilters {
  const terms: string[] = [...freeText(query.query)];

  const from = phrase(query.from, MAX_FIELD_CHARS);
  if (from !== undefined) terms.push(`from:${from}`);
  const to = phrase(query.to, MAX_FIELD_CHARS);
  if (to !== undefined) terms.push(`to:${to}`);
  const subject = phrase(query.subject, MAX_FIELD_CHARS);
  if (subject !== undefined) terms.push(`subject:${subject}`);

  if (query.since !== undefined) terms.push(`after:${toEpochSeconds(query.since)}`);
  if (query.until !== undefined) terms.push(`before:${toEpochSeconds(query.until)}`);

  const folder = folderFilter(query.folder);
  if (folder.term !== undefined) terms.push(folder.term);

  if (query.hasAttachment !== undefined) terms.push(query.hasAttachment ? "has:attachment" : "-has:attachment");
  if (query.unread !== undefined) terms.push(query.unread ? "is:unread" : "-is:unread");

  const result: GmailFilters = {
    includeSpamTrash: folder.labelId === "TRASH" || folder.labelId === "SPAM",
  };
  if (terms.length > 0) result.q = terms.join(" ");
  if (folder.labelId !== undefined) result.labelId = folder.labelId;
  return result;
}
