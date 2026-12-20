/**
 * Microsoft Graph request building for the M365 read path: fixed targets, ID and folder validation,
 * search filters and `@odata.nextLink` handling. Pure functions, no I/O.
 *
 * ## How mixed search filters are handled
 *
 * Graph rejects `$search` combined with `$filter` or `$orderby`, and `$filter` + `$orderby` only works
 * when the ordered property is the first one filtered. So one request never uses both:
 *
 * - **Text mode** (`query`, `from`, `to` or `subject` given): the request uses `$search` only. Each
 *   value becomes one quoted KQL phrase (`"…"`, `from:"…"`, `to:"…"`, `subject:"…"`) joined with
 *   AND, so user text can never add operators or fields. `since`/`until` are sent as day-precision
 *   `received>=` / `received<=` terms. `unread`, `hasAttachment` and the exact `since`/`until`
 *   instants cannot be expressed reliably in KQL, so the adapter enforces them on each returned
 *   page. A page can therefore hold fewer than `limit` results, even none, while `nextCursor` is
 *   still set. Results come in Graph's relevance order.
 * - **Filter mode** (none of those four): the request uses `$filter` + `$orderby=receivedDateTime desc`.
 *   `receivedDateTime` is always the first clause (floor 1900-01-01 when `since` is absent), which
 *   satisfies Graph's rule for combining `$filter` with `$orderby`. All values come from parsed
 *   dates and booleans, never from user text. Pages are exact.
 *
 * Every query string is built with URLSearchParams. Nothing outside a fixed Graph origin is
 * requested, and no URL from a client or from Graph is ever fetched.
 */
import { AdapterError } from "./errors.js";
import { decodeCursor, encodeCursor, resolveLimit, type Continuation, type CursorScope } from "./read.js";
import type { Account, SearchQuery } from "./types.js";

export const GRAPH_ORIGIN = "https://graph.microsoft.com";
const GRAPH_VERSION = "v1.0";

export const MESSAGE_SUMMARY_SELECT =
  "id,conversationId,parentFolderId,from,toRecipients,receivedDateTime,sentDateTime,subject,bodyPreview,hasAttachments,isRead";
export const MESSAGE_FULL_SELECT = `${MESSAGE_SUMMARY_SELECT},ccRecipients,body,flag`;
/** Attachment metadata only: no content bytes are requested or read. */
export const ATTACHMENT_EXPAND = "attachments($select=id,name,contentType,size,isInline)";

const MAX_NEXT_LINK_CHARS = 16 * 1024;
const MAX_TEXT_FILTER_CHARS = 256;
const MAX_QUERY_CHARS = 512;
const FILTER_FLOOR = "1900-01-01T00:00:00Z";

// ---------------------------------------------------------------------------
// IDs, folders, mailbox
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[A-Za-z0-9_=.-]{1,512}$/;

/** Graph message, attachment and folder IDs: URL-safe base64-like, never `/ \ ? # %` and never a dot segment. */
export function isSafeGraphId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value) && !/^\.+$/.test(value);
}

const WELL_KNOWN_FOLDERS: ReadonlyMap<string, string> = new Map([
  ["inbox", "inbox"],
  ["drafts", "drafts"],
  ["draft", "drafts"],
  ["sent", "sentitems"],
  ["sentitems", "sentitems"],
  ["trash", "deleteditems"],
  ["deleted", "deleteditems"],
  ["deleteditems", "deleteditems"],
  ["junk", "junkemail"],
  ["junkemail", "junkemail"],
  ["spam", "junkemail"],
  ["archive", "archive"],
  ["outbox", "outbox"],
]);

/** A well-known folder name (case-insensitive, common aliases) or a Graph folder ID. Anything else is `not_found`. */
function folderSegment(folder: string): string {
  const known = WELL_KNOWN_FOLDERS.get(folder.toLowerCase());
  if (known !== undefined) return known;
  if (!isSafeGraphId(folder)) throw new AdapterError("not_found");
  return folder;
}

const ADDRESS_PATTERN = /^[A-Za-z0-9._+'=-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

/** Path segments below `/v1.0` for the account's mailbox: `me`, or `users/{address}` for a shared mailbox. */
function mailboxSegments(account: Account): string[] {
  if (account.provider !== "m365") throw new AdapterError("provider_error");
  if (account.mailboxType === "own") return ["me"];
  if (account.mailboxType !== "shared" || !ADDRESS_PATTERN.test(account.address)) throw new AdapterError("provider_error");
  return ["users", account.address];
}

function urlFor(segments: readonly string[]): string {
  return `${GRAPH_ORIGIN}/${GRAPH_VERSION}/${segments.map(encodeURIComponent).join("/")}`;
}

/** `GET …/messages/{id}?$select=…&$expand=…`. An unusable ID is `not_found` before any request. */
export function buildMessageUrl(account: Account, providerId: string): string {
  if (!isSafeGraphId(providerId)) throw new AdapterError("not_found");
  const params = new URLSearchParams();
  params.set("$select", MESSAGE_FULL_SELECT);
  params.set("$expand", ATTACHMENT_EXPAND);
  return `${urlFor([...mailboxSegments(account), "messages", providerId])}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

interface DateBounds {
  /** Inclusive lower bound, whole seconds, ms since epoch. */
  sinceMs?: number;
  /** Exclusive upper bound, whole seconds, ms since epoch. */
  untilExclusiveMs?: number;
}

export interface PageFilter extends DateBounds {
  unread?: boolean;
  hasAttachment?: boolean;
}

export interface SearchRequest {
  url: string;
  mode: "text" | "filter";
  /** Constraints Graph cannot enforce in text mode; applied to every returned page. Empty in filter mode. */
  pageFilter: PageFilter;
  /** Decoded path segments a returned `@odata.nextLink` must have. */
  nextLinkSegments: string[];
  scope: CursorScope;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DAY_MS = 86_400_000;

function invalidInput(): AdapterError {
  return new AdapterError("provider_error");
}

/** Strict ISO 8601 date or date-time with offset. Returns whole-second ms; `dateOnly` tells the caller which form it was. */
function parseInstant(value: string): { ms: number; dateOnly: boolean } {
  const dateOnly = DATE_ONLY.exec(value) !== null;
  const parts = DATE_ONLY.exec(value) ?? DATE_TIME.exec(value);
  if (parts === null) throw invalidInput();
  const ms = Date.parse(dateOnly ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(ms)) throw invalidInput();
  // Date.parse rolls impossible days over (2026-02-30 becomes 2026-03-02); the written calendar day must be real.
  const [, y, m, d] = parts;
  const calendar = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== `${y}-${m}-${d}`) {
    throw invalidInput();
  }
  return { ms: Math.floor(ms / 1000) * 1000, dateOnly };
}

function isoSeconds(ms: number): string {
  try {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    throw invalidInput();
  }
}

/**
 * `since` is inclusive. `until` is inclusive too: a date-only value covers that whole UTC day, a
 * date-time value covers up to and including that second. Date-only values are UTC days.
 */
function dateBounds(q: SearchQuery): DateBounds {
  const bounds: DateBounds = {};
  if (q.since !== undefined && q.since.trim() !== "") bounds.sinceMs = parseInstant(q.since.trim()).ms;
  if (q.until !== undefined && q.until.trim() !== "") {
    const until = parseInstant(q.until.trim());
    bounds.untilExclusiveMs = until.ms + (until.dateOnly ? DAY_MS : 1000);
  }
  return bounds;
}

/** One-line user text for a KQL phrase: no control characters, no quotes or backslashes, bounded length. */
function phraseText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > max * 4) throw invalidInput();
  const text = value
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029"\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) throw invalidInput();
  return text === "" ? undefined : text;
}

/** A quoted KQL phrase inside the `$search="…"` wrapper. The text holds no `"` or `\`, so it cannot end the phrase. */
function kqlPhrase(text: string, field?: string): string {
  return `${field === undefined ? "" : `${field}:`}\\"${text}\\"`;
}

function kqlDay(ms: number): string {
  return isoSeconds(ms).slice(0, 10);
}

export function normalizeFolder(folder: string | undefined): string | undefined {
  if (folder === undefined || folder.trim() === "") return undefined;
  return folderSegment(folder.trim());
}

/**
 * Builds the first-page or continuation request for a search. A continuation comes only from
 * `decodeCursor`, which binds it to this account and this exact search.
 */
export function buildSearchRequest(account: Account, q: SearchQuery): SearchRequest {
  const base = mailboxSegments(account);
  const folder = normalizeFolder(q.folder);
  const segments = folder === undefined ? [...base, "messages"] : [...base, "mailFolders", folder, "messages"];
  const scope: CursorScope = { provider: "m365", accountId: account.accountId, query: q };
  const continuation = q.cursor === undefined ? undefined : decodeCursor(q.cursor, scope);

  const params = new URLSearchParams();
  params.set("$top", String(resolveLimit(q.limit)));
  params.set("$select", MESSAGE_SUMMARY_SELECT);

  const bounds = dateBounds(q);
  const text = phraseText(q.query, MAX_QUERY_CHARS);
  const from = phraseText(q.from, MAX_TEXT_FILTER_CHARS);
  const to = phraseText(q.to, MAX_TEXT_FILTER_CHARS);
  const subject = phraseText(q.subject, MAX_TEXT_FILTER_CHARS);
  const terms: string[] = [];
  if (text !== undefined) terms.push(kqlPhrase(text));
  if (from !== undefined) terms.push(kqlPhrase(from, "from"));
  if (to !== undefined) terms.push(kqlPhrase(to, "to"));
  if (subject !== undefined) terms.push(kqlPhrase(subject, "subject"));

  let mode: SearchRequest["mode"];
  let pageFilter: PageFilter = {};
  if (terms.length > 0) {
    mode = "text";
    if (bounds.sinceMs !== undefined) terms.push(`received>=${kqlDay(bounds.sinceMs)}`);
    if (bounds.untilExclusiveMs !== undefined) terms.push(`received<=${kqlDay(bounds.untilExclusiveMs - 1000)}`);
    params.set("$search", `"${terms.join(" AND ")}"`);
    pageFilter = { ...bounds };
    if (q.unread !== undefined) pageFilter.unread = q.unread;
    if (q.hasAttachment !== undefined) pageFilter.hasAttachment = q.hasAttachment;
  } else {
    mode = "filter";
    const clauses: string[] = [];
    if (bounds.sinceMs !== undefined || bounds.untilExclusiveMs !== undefined || q.unread !== undefined || q.hasAttachment !== undefined) {
      // receivedDateTime must come first: Graph requires $orderby properties to lead the $filter.
      clauses.push(`receivedDateTime ge ${bounds.sinceMs === undefined ? FILTER_FLOOR : isoSeconds(bounds.sinceMs)}`);
      if (bounds.untilExclusiveMs !== undefined) clauses.push(`receivedDateTime lt ${isoSeconds(bounds.untilExclusiveMs)}`);
      if (q.unread !== undefined) clauses.push(`isRead eq ${q.unread ? "false" : "true"}`);
      if (q.hasAttachment !== undefined) clauses.push(`hasAttachments eq ${q.hasAttachment ? "true" : "false"}`);
      params.set("$filter", clauses.join(" and "));
    }
    params.set("$orderby", "receivedDateTime desc");
  }

  if (continuation !== undefined) params.set(continuation.kind === "skip" ? "$skip" : "$skiptoken", continuation.value);

  return {
    url: `${urlFor(segments)}?${params.toString()}`,
    mode,
    pageFilter,
    nextLinkSegments: [GRAPH_VERSION, ...segments],
    scope,
  };
}

// ---------------------------------------------------------------------------
// @odata.nextLink
// ---------------------------------------------------------------------------

/** `mailFolders('id')` and `users('a@b')` become two segments; everything is percent-decoded. */
function decodedSegments(pathname: string): string[] | undefined {
  const out: string[] = [];
  for (const raw of pathname.split("/").slice(1)) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    const keyed = /^([A-Za-z]+)\('([^'/()]*)'\)$/.exec(segment);
    if (keyed !== null) out.push(keyed[1] ?? "", keyed[2] ?? "");
    else out.push(segment);
  }
  return out;
}

/**
 * Validates a returned `@odata.nextLink` and extracts only its continuation.
 *
 * The link is never requested. It must be https on the exact Graph origin, with no credentials,
 * port or fragment, and its path must be this mailbox and folder collection. Exactly one
 * `$skiptoken` or decimal `$skip` must be present. Every other parameter is ignored, because the
 * next request is rebuilt from the original search. Anything else is a `provider_error`.
 */
export function continuationFromNextLink(nextLink: unknown, expectedSegments: readonly string[]): Continuation {
  if (typeof nextLink !== "string" || nextLink.length === 0 || nextLink.length > MAX_NEXT_LINK_CHARS) throw invalidLink();
  let url: URL;
  try {
    url = new URL(nextLink);
  } catch {
    throw invalidLink();
  }
  if (
    url.origin !== GRAPH_ORIGIN ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.hash !== ""
  ) {
    throw invalidLink();
  }
  const actual = decodedSegments(url.pathname);
  if (actual === undefined || actual.length !== expectedSegments.length) throw invalidLink();
  // Segment 0 is the API version, segment 1 `me` or `users`; the mailbox address, when present, ignores case.
  const mailboxIndex = expectedSegments[1] === "users" ? 2 : -1;
  for (let i = 0; i < actual.length; i += 1) {
    const a = actual[i] ?? "";
    const e = expectedSegments[i] ?? "";
    if (i === mailboxIndex ? a.toLowerCase() !== e.toLowerCase() : a !== e) throw invalidLink();
  }

  const skipTokens = url.searchParams.getAll("$skiptoken");
  const skips = url.searchParams.getAll("$skip");
  if (skipTokens.length + skips.length !== 1) throw invalidLink();
  const continuation: Continuation =
    skipTokens[0] !== undefined
      ? { kind: "skiptoken", value: skipTokens[0] }
      : { kind: "skip", value: skips[0] ?? "" };
  return continuation;
}

function invalidLink(): AdapterError {
  return new AdapterError("provider_error");
}

/** Client cursor for the next page, or `undefined` when Graph reports no further page. */
export function nextCursorFor(request: SearchRequest, nextLink: unknown): string | undefined {
  if (nextLink === undefined || nextLink === null) return undefined;
  return encodeCursor(request.scope, continuationFromNextLink(nextLink, request.nextLinkSegments));
}
