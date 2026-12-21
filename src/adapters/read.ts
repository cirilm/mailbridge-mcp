/**
 * Shared P0 read-path contract for the Gmail and Microsoft Graph adapters:
 * limits, a bounded GET-JSON helper and the search cursor codec.
 */
import { createHash } from "node:crypto";
import { AdapterError, errorFromStatus, toAdapterError } from "./errors.js";
import type { Provider, SearchQuery } from "./types.js";

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const MIN_PAGE_SIZE = 1;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_PAGE_SIZE = 20;
/** Maximum concurrent per-message requests when a Gmail search needs metadata fetches. */
export const GMAIL_CONCURRENCY = 5;
/** Maximum characters of one body representation (text or HTML). Larger bodies are rejected, not truncated. */
export const MAX_BODY_CHARS = 200_000;
/** Maximum bytes of one provider JSON response. Leaves room for two escaped 200k-char bodies. */
export const MAX_PROVIDER_JSON_BYTES = 4 * 1024 * 1024;
/** Deadline for one provider request, including reading the body. */
export const REQUEST_DEADLINE_MS = 15_000;
/** Maximum length of an encoded cursor and of the provider continuation value inside it. */
export const MAX_CURSOR_CHARS = 4096;
export const MAX_CONTINUATION_CHARS = 2048;

/** Page size from a caller value: missing or NaN gives the default, anything else is truncated and clamped to 1..100. */
export function resolveLimit(limit?: number): number {
  if (limit === undefined || Number.isNaN(limit)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(MIN_PAGE_SIZE, Math.trunc(limit)));
}

/** Throws `too_large` when one body representation exceeds MAX_BODY_CHARS. Call once for text and once for HTML. */
export function assertBodyWithinLimit(body: string): void {
  if (body.length > MAX_BODY_CHARS) throw new AdapterError("too_large");
}

// ---------------------------------------------------------------------------
// Date bounds
// ---------------------------------------------------------------------------

/**
 * `since` and `until` mean the same thing for every caller and every provider:
 *
 * - Whole-second UTC precision. Fractions of a second are dropped, offsets are converted to UTC.
 * - `since` is inclusive: a message at that second matches.
 * - `until` is inclusive too. A date-only value covers that whole UTC day; a date-time value covers
 *   up to and including that second. Date-only values are UTC days, never local days.
 * - Only ISO 8601 `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm[:ss[.fff]]` with a mandatory `Z` or `±HH:MM` offset,
 *   real calendar dates, years 1970 to 9998. Anything else, surrounding whitespace and an empty range
 *   (`since` after `until`) are invalid.
 */
export interface DateBounds {
  /** Inclusive lower bound in whole seconds since the epoch. */
  sinceSec?: number;
  /** Exclusive upper bound in whole seconds since the epoch. */
  untilExclusiveSec?: number;
}

export interface ParsedReadDate {
  /** Whole seconds since the epoch, floored. */
  seconds: number;
  dateOnly: boolean;
}

const DAY_SECONDS = 86_400;
const MIN_DATE_YEAR = 1970;
const MAX_DATE_YEAR = 9998;
const READ_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** Parses one `since` or `until` value, or returns undefined when it is not a valid date. Never throws. */
export function parseReadDate(value: unknown): ParsedReadDate | undefined {
  const m = typeof value === "string" ? READ_DATE.exec(value) : null;
  if (m === null) return undefined;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (year < MIN_DATE_YEAR || year > MAX_DATE_YEAR) return undefined;
  const probe = new Date(Date.UTC(year, month - 1, day));
  // Date arithmetic rolls 30 February over to March, so the written calendar day must be real.
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return undefined;

  const dateOnly = m[4] === undefined;
  const [hour, minute, second] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  let offsetMinutes = 0;
  const offset = m[7];
  if (offset !== undefined && offset !== "Z") {
    const [offsetHour, offsetMinute] = [Number(offset.slice(1, 3)), Number(offset.slice(4, 6))];
    if (offsetHour > 23 || offsetMinute > 59) return undefined;
    offsetMinutes = (offset.startsWith("-") ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  return { seconds: ms / 1000, dateOnly };
}

function untilExclusive(parsed: ParsedReadDate): number {
  return parsed.seconds + (parsed.dateOnly ? DAY_SECONDS : 1);
}

/**
 * Bounds for a `since`/`until` pair. Absent values are open. Throws `provider_error` for an invalid
 * value or an empty range; callers that need to tell the two apart check each value with
 * `parseReadDate` first.
 */
export function dateBounds(since?: string, until?: string): DateBounds {
  const bounds: DateBounds = {};
  if (since !== undefined) {
    const parsed = parseReadDate(since);
    if (parsed === undefined) throw new AdapterError("provider_error");
    bounds.sinceSec = parsed.seconds;
  }
  if (until !== undefined) {
    const parsed = parseReadDate(until);
    if (parsed === undefined) throw new AdapterError("provider_error");
    bounds.untilExclusiveSec = untilExclusive(parsed);
  }
  if (bounds.sinceSec !== undefined && bounds.untilExclusiveSec !== undefined && bounds.sinceSec >= bounds.untilExclusiveSec) {
    throw new AdapterError("provider_error");
  }
  return bounds;
}

// ---------------------------------------------------------------------------
// Bounded GET JSON
// ---------------------------------------------------------------------------

/** The part of the native `fetch` signature this module needs; inject a fake in tests. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface GetJsonOptions {
  fetchImpl?: FetchFn;
  deadlineMs?: number;
  maxBytes?: number;
  /**
   * Caller cancellation, separate from the request deadline. Aborting it stops the request, cancels
   * the body and fails with `provider_error`. A signal that is already aborted makes no request.
   */
  signal?: AbortSignal;
}

/** Fixed origins and path prefixes adapters may call. Anything else is refused before a request is made. */
const ALLOWED_TARGETS: readonly { origin: string; pathPrefixes: readonly string[] }[] = [
  { origin: "https://gmail.googleapis.com", pathPrefixes: ["/gmail/v1/users/me/"] },
  { origin: "https://graph.microsoft.com", pathPrefixes: ["/v1.0/me/", "/v1.0/users/"] },
];

function checkedUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AdapterError("provider_error");
  }
  const allowed =
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.hash === "" &&
    !/%2f|%5c/i.test(url.pathname) &&
    ALLOWED_TARGETS.some((t) => t.origin === url.origin && t.pathPrefixes.some((p) => url.pathname.startsWith(p)));
  if (!allowed) throw new AdapterError("provider_error");
  return url;
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // Nothing useful to do; the body is not needed.
  }
}

/**
 * GET one provider URL and return its parsed JSON as `unknown` (callers validate the shape).
 *
 * - Only the allowed Gmail and Graph origins and path prefixes are reachable, over https.
 * - Redirects are never followed and count as an error.
 * - The whole request, including the body, has a deadline, and can also be cancelled by `options.signal`.
 * - The body is read as a stream and abandoned once it passes `maxBytes`.
 * - Every failure is an AdapterError. Error bodies are never read, nothing is logged.
 */
export async function getJson(url: string, accessToken: string, options: GetJsonOptions = {}): Promise<unknown> {
  return requestJson(url, accessToken, options);
}

/** Fixed provider endpoints only. Submission is never retried. */
export interface ProviderPost {
  body?: string;
  mime?: boolean;
  submission?: "gmail" | "m365";
}

export async function requestJson(url: string, accessToken: string, options: GetJsonOptions, post?: ProviderPost): Promise<unknown> {
  let uncertain = false;
  const { fetchImpl = fetch, deadlineMs = REQUEST_DEADLINE_MS, maxBytes = MAX_PROVIDER_JSON_BYTES, signal } = options;
  try {
    if (signal?.aborted) throw new AdapterError("provider_error");
    const target = checkedUrl(url);
    if (accessToken === "") throw new AdapterError("auth_expired");

    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    // One stop path for the deadline and for caller cancellation.
    let stop: (error: AdapterError) => void = () => undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      stop = reject;
    });
    const halt = (): void => {
      controller.abort();
      void reader?.cancel().catch(() => undefined);
      stop(new AdapterError("provider_error"));
    };
    const timer = setTimeout(halt, deadlineMs);
    signal?.addEventListener("abort", halt, { once: true });

    const request = (async (): Promise<unknown> => {
      uncertain = !!post?.submission;
      const res = await fetchImpl(target.href, {
        method: post ? "POST" : "GET",
        headers: {
          Accept: "application/json", Authorization: `Bearer ${accessToken}`,
          ...(post?.body === undefined ? {} : { "Content-Type": post.mime ? "text/plain" : "application/json" }),
        },
        ...(post?.body === undefined ? {} : { body: post.body }),
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
      });
      if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
        await discard(res);
        throw new AdapterError("provider_error");
      }
      if (!res.ok) {
        if ([400, 401, 403, 404, 409, 412, 413, 422, 429].includes(res.status)) uncertain = false;
        await discard(res);
        throw errorFromStatus(res.status);
      }
      if (post?.submission === "m365") {
        void discard(res);
        if (res.status !== 202) throw new AdapterError("send_unknown");
        return {};
      }
      if (Number(res.headers.get("content-length")) > maxBytes) {
        await discard(res);
        throw new AdapterError("too_large");
      }
      if (res.body === null) throw new AdapterError("provider_error");

      reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new AdapterError("too_large");
        }
        chunks.push(value);
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      return JSON.parse(text) as unknown;
    })();

    try {
      return await Promise.race([request, stopped]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", halt);
    }
  } catch (err) {
    if (uncertain) throw new AdapterError("send_unknown");
    throw toAdapterError(err);
  }
}

// ---------------------------------------------------------------------------
// Search cursor
// ---------------------------------------------------------------------------

/**
 * Cursors are opaque to clients and untrusted when they come back: they carry no secret, no URL and
 * no authority. A cursor only says where to continue one search for one account; the caller must
 * still authorize the account and build the provider request itself, putting the value in a single
 * query parameter via URLSearchParams.
 */
export type CursorProvider = Extract<Provider, "gmail" | "m365">;

/** The provider continuation: Gmail `pageToken`, Graph `$skiptoken`, or Graph decimal `$skip`. */
export interface Continuation {
  kind: "pageToken" | "skiptoken" | "skip";
  value: string;
}

/** What a cursor is bound to. `query.cursor` is ignored; every other search field, including `limit`, counts. */
export interface CursorScope {
  provider: CursorProvider;
  accountId: string;
  query: SearchQuery;
}

const CURSOR_VERSION = 1;
const CURSOR_KEYS = "a,h,k,p,t,v";
const KINDS_BY_PROVIDER: Readonly<Record<CursorProvider, readonly Continuation["kind"][]>> = {
  gmail: ["pageToken"],
  m365: ["skiptoken", "skip"],
};

/**
 * Hash of what makes two searches the same search. `since` and `until` count by their meaning (the
 * bounds they resolve to), so `until: "2026-03-05"` and `until: "2026-03-05T23:59:59Z"` or the same
 * instant in another offset share a cursor, while any different range does not. `limit` counts as
 * the page size the adapter actually uses.
 */
function searchHash(query: SearchQuery): string {
  const fields = (Object.entries(query) as [string, unknown][])
    .filter(([key, value]) => key !== "cursor" && value !== undefined)
    .map(([key, value]): [string, unknown] => {
      if (key === "since") return [key, parseReadDate(value)?.seconds ?? value];
      if (key === "until") {
        const parsed = parseReadDate(value);
        return [key, parsed === undefined ? value : untilExclusive(parsed)];
      }
      if (key === "limit") return [key, resolveLimit(typeof value === "number" ? value : undefined)];
      return [key, value];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(fields)).digest("base64url");
}

function isContinuationValid(provider: CursorProvider, kind: unknown, value: unknown): kind is Continuation["kind"] {
  if (typeof kind !== "string" || typeof value !== "string") return false;
  if (!(KINDS_BY_PROVIDER[provider] as readonly string[]).includes(kind)) return false;
  if (kind === "skip") return /^(?:0|[1-9]\d{0,8})$/.test(value);
  return value.length <= MAX_CONTINUATION_CHARS && /^[A-Za-z0-9_.~+/=:%-]+$/.test(value) && !value.includes("://");
}

/** Encodes a provider continuation into a client cursor. An unusable continuation from the provider is a `provider_error`. */
export function encodeCursor(scope: CursorScope, continuation: Continuation): string {
  if (!isContinuationValid(scope.provider, continuation.kind, continuation.value)) {
    throw new AdapterError("provider_error");
  }
  const payload = {
    v: CURSOR_VERSION,
    p: scope.provider,
    a: scope.accountId,
    h: searchHash(scope.query),
    k: continuation.kind,
    t: continuation.value,
  };
  const cursor = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (cursor.length > MAX_CURSOR_CHARS) throw new AdapterError("provider_error");
  return cursor;
}

/**
 * Strictly decodes a client cursor for the given scope. Anything malformed, oversized, from another
 * provider or account, or from a different search is rejected with `not_found` and no detail.
 */
export function decodeCursor(cursor: string, scope: CursorScope): Continuation {
  const reject = (): AdapterError => new AdapterError("not_found");
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > MAX_CURSOR_CHARS) throw reject();
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw reject();

  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) throw reject(); // non-canonical encoding
  const json = bytes.toString("utf8");
  if (!Buffer.from(json, "utf8").equals(bytes)) throw reject(); // invalid UTF-8

  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    throw reject();
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw reject();
  const fields = payload as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== CURSOR_KEYS) throw reject();

  const { v, p, a, h, k, t } = fields;
  if (v !== CURSOR_VERSION || p !== scope.provider || a !== scope.accountId || h !== searchHash(scope.query)) {
    throw reject();
  }
  if (typeof t !== "string" || !isContinuationValid(scope.provider, k, t)) throw reject();
  return { kind: k, value: t };
}
