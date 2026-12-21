/**
 * Provider cursors and page construction. A cursor only says where to continue one mailbox. It carries no secret, no
 * credential and no message content, and it is never trusted: anything malformed, oversized or from another provider
 * decodes to `undefined`, which the caller treats as a reset (silent baseline).
 */
import { createHash } from "node:crypto";
import { AdapterError } from "../adapters/errors.js";
import type { Page } from "../db/notifications.js";
import { classify, GRAPH_ORIGIN } from "./http.js";
import { MAX_BASELINE_DIGESTS, MAX_CURSOR_BYTES, MAX_ID_BYTES, MAX_PAGE_IDS } from "./limits.js";

export type GmailCursor = { p: "gmail"; h: string; t?: string; s?: number };
/**
 * `base` walks the first delta silently. `delta` reports. `b` is the earliest receive time (ms) that counts as new. It is
 * fixed when the baseline starts and kept until the cursor is reset. `x` lists digests of the baseline messages received
 * at or after `b`, so a later update of one is not mistaken for new mail; `e` is an upper bound of their receive times
 * (always present with `x`), after which the list is dropped.
 */
export type GraphCursor = { p: "m365"; m: "base" | "delta"; u: string; b?: number; x?: string[]; e?: number };
export type ImapCursor = { p: "imap"; y: number; n: number };
export type Cursor = GmailCursor | GraphCursor | ImapCursor;

const HISTORY = /^[1-9][0-9]{0,19}$/;
const TOKEN = /^[A-Za-z0-9_.~+/=:%-]{1,2048}$/;
const MAX_URL_CHARS = 12000;
const DIGEST = /^[A-Za-z0-9_-]{16}$/;
const UINT32 = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 0xffffffff;

export const validHistoryId = (v: unknown): v is string => typeof v === "string" && HISTORY.test(v);
export const validPageToken = (v: unknown): v is string => typeof v === "string" && TOKEN.test(v);

const DELTA_PARAMS = new Set(["$skiptoken", "$deltatoken", "$select", "$filter", "$top", "$orderby"]);

/**
 * A Graph delta continuation from the provider. It is only ever followed when it is https on the exact Graph origin,
 * on this user's inbox delta path, without credentials, port or fragment, and with exactly one state token. Redirects
 * are refused by the HTTP layer. Returns the normalized URL.
 */
export function validateDeltaUrl(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_CHARS) throw new AdapterError("provider_error");
  const { kind, url } = classify(raw);
  if (kind !== "graph-delta" || url.origin !== GRAPH_ORIGIN) throw new AdapterError("provider_error");
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!DELTA_PARAMS.has(key) || seen.has(key)) throw new AdapterError("provider_error");
    seen.add(key);
  }
  const state = Number(seen.has("$skiptoken")) + Number(seen.has("$deltatoken"));
  if (state !== 1) throw new AdapterError("provider_error");
  for (const key of ["$skiptoken", "$deltatoken"]) {
    const value = url.searchParams.get(key);
    if (value !== null && (value.length === 0 || value.length > 8192)) throw new AdapterError("provider_error");
  }
  return url.href;
}

/** An opaque, fixed-size digest of an opaque message ID. Never reversible into the ID, never contains content. */
export const idDigest = (id: string): string => createHash("sha256").update(id).digest("base64url").slice(0, 16);

export function encodeCursor(cursor: Cursor): string {
  const text = JSON.stringify({ v: 1, ...cursor });
  if (Buffer.byteLength(text) > MAX_CURSOR_BYTES) throw new AdapterError("too_large");
  return text;
}

/** Strict decode for one provider. Never throws. A different provider, field or shape is a reset. */
export function decodeCursor(raw: string | null | undefined, provider: "gmail"): GmailCursor | undefined;
export function decodeCursor(raw: string | null | undefined, provider: "m365"): GraphCursor | undefined;
export function decodeCursor(raw: string | null | undefined, provider: "imap"): ImapCursor | undefined;
export function decodeCursor(raw: string | null | undefined, provider: Cursor["p"]): Cursor | undefined {
  if (typeof raw !== "string" || raw.length === 0 || Buffer.byteLength(raw) > MAX_CURSOR_BYTES) return undefined;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const c = value as Record<string, unknown>;
  const only = (...keys: string[]) => Object.keys(c).every(k => k === "v" || k === "p" || keys.includes(k));
  if (c.v !== 1 || c.p !== provider) return undefined;
  if (provider === "gmail") {
    if (!only("h", "t", "s") || !validHistoryId(c.h) || (c.t !== undefined && !validPageToken(c.t))) return undefined;
    if (c.s !== undefined && (!Number.isInteger(c.s) || (c.s as number) < 1 || (c.s as number) > 1_000_000)) return undefined;
    return { p: "gmail", h: c.h, ...(c.t === undefined ? {} : { t: c.t as string }), ...(c.s === undefined ? {} : { s: c.s as number }) };
  }
  if (provider === "m365") {
    if (!only("m", "u", "b", "x", "e") || (c.m !== "base" && c.m !== "delta")) return undefined;
    const time = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
    if (c.b !== undefined && !time(c.b)) return undefined;
    if (c.m === "delta" && c.b === undefined) return undefined;
    // The digest list needs a reference time and an expiry bound, and is never empty (it is simply left out).
    if ((c.x === undefined) !== (c.e === undefined) || (c.x !== undefined && c.b === undefined)) return undefined;
    if (c.e !== undefined && !time(c.e)) return undefined;
    if (c.x !== undefined && (!Array.isArray(c.x) || c.x.length < 1 || c.x.length > MAX_BASELINE_DIGESTS ||
        !c.x.every(d => typeof d === "string" && DIGEST.test(d)) || new Set(c.x).size !== c.x.length)) return undefined;
    let u: string;
    try { u = validateDeltaUrl(c.u); } catch { return undefined; }
    return { p: "m365", m: c.m, u, ...(c.b === undefined ? {} : { b: c.b as number }),
      ...(c.x === undefined ? {} : { x: c.x as string[], e: c.e as number }) };
  }
  if (!only("y", "n") || !UINT32(c.y) || !UINT32(c.n)) return undefined;
  return { p: "imap", y: c.y, n: c.n };
}

/** One bounded, deduplicated page. Cursor and IDs are checked against the repository's storage limits. */
export function buildPage(cursor: Cursor, ids: Iterable<string>, more = false): Page {
  const messageIds = [...new Set(ids)];
  if (messageIds.length > MAX_PAGE_IDS || messageIds.some(id => typeof id !== "string" || !id ||
      Buffer.byteLength(id) > MAX_ID_BYTES || /[\u0000-\u001f\u007f]/.test(id))) throw new AdapterError("too_large");
  return { cursor: encodeCursor(cursor), messageIds, ...(more ? { more: true } : {}) };
}
