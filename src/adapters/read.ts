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
// Bounded GET JSON
// ---------------------------------------------------------------------------

/** The part of the native `fetch` signature this module needs; inject a fake in tests. */
export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface GetJsonOptions {
  fetchImpl?: FetchFn;
  deadlineMs?: number;
  maxBytes?: number;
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
 * - The whole request, including the body, has a deadline.
 * - The body is read as a stream and abandoned once it passes `maxBytes`.
 * - Every failure is an AdapterError. Error bodies are never read, nothing is logged.
 */
export async function getJson(url: string, accessToken: string, options: GetJsonOptions = {}): Promise<unknown> {
  const { fetchImpl = fetch, deadlineMs = REQUEST_DEADLINE_MS, maxBytes = MAX_PROVIDER_JSON_BYTES } = options;
  try {
    const target = checkedUrl(url);
    if (accessToken === "") throw new AdapterError("auth_expired");

    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        void reader?.cancel().catch(() => undefined);
        reject(new AdapterError("provider_error"));
      }, deadlineMs);
    });

    const request = (async (): Promise<unknown> => {
      const res = await fetchImpl(target.href, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
        redirect: "manual",
        cache: "no-store",
        signal: controller.signal,
      });
      if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
        await discard(res);
        throw new AdapterError("provider_error");
      }
      if (!res.ok) {
        await discard(res);
        throw errorFromStatus(res.status);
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
      return await Promise.race([request, deadline]);
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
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

function searchHash(query: SearchQuery): string {
  const fields = (Object.entries(query) as [string, unknown][])
    .filter(([key, value]) => key !== "cursor" && value !== undefined)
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
