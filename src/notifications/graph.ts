/**
 * Microsoft Graph delta polling and the subscription lifecycle.
 *
 * Delta: the first sync walks a short recent window silently and keeps only the state URL. Every continuation URL is
 * validated (exact HTTPS Graph origin, this user's inbox delta path, one state token) before it is stored or followed,
 * and redirects are never followed. Only IDs of messages received at or after the baseline reference time (and not older
 * than the report horizon) are reported, because delta also returns changes to old messages.
 *
 * The reference time is read when the first baseline request starts (before any credential wait) and is then frozen: it
 * is persisted in the cursor through every baseline continuation and every later sync, and only a 410 (expired state)
 * discards it. Baseline messages received at or after it are not reported, but they are remembered as bounded digests of
 * their opaque IDs in the cursor (`x`), so a later update of one of them is not mistaken for new mail. A message that
 * arrives after the reference time but is not part of the baseline is reported when delta first shows it. Baseline items
 * never become events. The digests are dropped once the newest of them is outside the six-day report horizon
 * (`MAX_NEW_AGE_MS`, shorter than the seven-day database dedup). When they do not fit (`MAX_BASELINE_DIGESTS` or the
 * cursor byte limit) the reference time moves up to the newest baseline response time and the list is dropped: everything received before that is then suppressed, so an ambiguous
 * message received in between is never alerted (at most a few such messages are missed) and polling itself is unaffected.
 * The new reference lies strictly beyond (one millisecond past) the latest covered time, which is the maximum of every
 * covered receive time and response time seen so far, kept monotonic across pages and cursor continuations. The reference
 * test is inclusive, so a baseline message received exactly at that time, or ahead of this clock, must not be left at or
 * after the new reference. Ignore timestamps more than five minutes ahead on both paths and repair legacy outliers.
 *
 * Subscriptions: payloads are never trusted for mail data. A subscription asks for `created` only, without resource data.
 * Reauthorization and renewal are one PATCH of `expirationDateTime`. `POST .../reauthorize` is never used, because
 * Microsoft advises against combining it with a renewal within ten minutes.
 */
import { AdapterError } from "../adapters/errors.js";
import { isSafeGraphId } from "../adapters/m365-query.js";
import type { Page } from "../db/notifications.js";
import { buildPage, idDigest, validateDeltaUrl, type GraphCursor } from "./cursor.js";
import { GRAPH_ORIGIN, isRecord, providerRequest, ProviderStatusError, type FetchFn } from "./http.js";
import {
  GRAPH_BASELINE_WINDOW_MS, GRAPH_LIFETIME_MS, MAX_BASELINE_DIGESTS, MAX_CURSOR_BYTES, MAX_NEW_AGE_MS, MAX_PAGE_IDS,
  MAX_PAGE_REQUESTS, MAX_REMOTE_EXPIRY_MS,
} from "./limits.js";
import type { Stepper } from "./types.js";

/** The one resource this engine subscribes to. Bindings and webhooks use exactly this string. */
export const GRAPH_RESOURCE = "me/mailFolders('inbox')/messages";
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const DELTA = GRAPH_ORIGIN + "/v1.0/me/mailFolders/inbox/messages/delta";
const bad = () => new AdapterError("provider_error");

export interface GraphContext { step: Stepper; signal: AbortSignal; fetchImpl?: FetchFn; now: () => number }

function initialUrl(now: number) {
  const since = new Date(now - GRAPH_BASELINE_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
  return DELTA + "?" + new URLSearchParams({ $select: "id,receivedDateTime", $filter: "receivedDateTime ge " + since }).toString();
}

function parsePage(json: unknown, accountId: string) {
  if (!isRecord(json) || !Array.isArray(json.value) || json.value.length > MAX_PAGE_IDS) throw bad();
  const items: { id: string; received: number }[] = [];
  for (const item of json.value) {
    if (!isRecord(item)) throw bad();
    if (item["@removed"] !== undefined) continue;
    if (!isSafeGraphId(item.id)) throw bad();
    const received = typeof item.receivedDateTime === "string" ? Date.parse(item.receivedDateTime) : NaN;
    items.push({ id: accountId + ":" + item.id, received });
  }
  const next = json["@odata.nextLink"];
  const delta = json["@odata.deltaLink"];
  if ((next === undefined) === (delta === undefined)) throw bad();
  return { items, next: next === undefined ? undefined : validateDeltaUrl(next), delta: delta === undefined ? undefined : validateDeltaUrl(delta) };
}

/**
 * The cursor to store. Baseline digests are kept only while they fit and while some of them can still matter. Otherwise
 * the reference time moves strictly beyond `seenUntil` (an upper bound of their receive times, so +1 ms because the
 * reference test is inclusive), which suppresses all of them, and every other message received before it, instead of
 * remembering them.
 */
function graphCursor(mode: "base" | "delta", u: string, reference: number | undefined, seen: ReadonlySet<string>,
  seenUntil: number | undefined, now: number): GraphCursor {
  const head: GraphCursor = { p: "m365", m: mode, u, ...(reference === undefined ? {} : { b: reference }) };
  if (!seen.size || seenUntil === undefined || reference === undefined) return head;
  if (seenUntil + MAX_NEW_AGE_MS >= now && seen.size <= MAX_BASELINE_DIGESTS) {
    const full: GraphCursor = { ...head, x: [...seen], e: seenUntil };
    if (Buffer.byteLength(JSON.stringify({ v: 1, ...full })) <= MAX_CURSOR_BYTES) return full;
  }
  return { ...head, b: Math.max(reference, seenUntil + 1) };
}

export async function graphFetch(ctx: GraphContext, cursor: GraphCursor | undefined): Promise<Page> {
  let mode: "base" | "delta" = cursor?.m ?? "base";
  let url = cursor?.u ?? initialUrl(ctx.now());
  let reference = cursor?.b;
  const seen = new Set(cursor?.x ?? []);
  let seenUntil = cursor?.e;
  // Recover legacy cursors poisoned by an implausible timestamp without skipping a delta.
  const start = ctx.now();
  if (reference !== undefined && reference > start + MAX_CLOCK_SKEW_MS + 1) reference = start;
  if (seenUntil !== undefined && seenUntil > start + MAX_CLOCK_SKEW_MS) seenUntil = start;
  const ids = new Set<string>();
  for (let request = 0; request < MAX_PAGE_REQUESTS; request++) {
    // Taken before the request (and before any credential wait): whatever the response holds was received no later than
    // this plus the request time, and anything that arrives afterwards is received after it. No skew allowance, so an old
    // message that delta returns again after an update is never mistaken for new mail. The baseline reads it once.
    const requested = ctx.now();
    if (mode === "base" && reference === undefined) reference = requested;
    let parsed;
    try {
      parsed = await ctx.step.run(async ({ account, creds }) => parsePage(
        (await providerRequest({
          method: "GET", url, token: creds.accessToken ?? "", signal: ctx.signal, fetchImpl: ctx.fetchImpl,
          prefer: "odata.maxpagesize=100",
        })).json, account.accountId));
    } catch (e) {
      // 410 means the delta state expired. Start again silently from a fresh window.
      if (e instanceof ProviderStatusError && e.status === 410) {
        // IDs gathered from earlier pages, the reference time and the remembered baseline belong to the expired state.
        ids.clear();
        seen.clear();
        seenUntil = undefined;
        mode = "base";
        reference = undefined;
        url = initialUrl(ctx.now());
        continue;
      }
      throw e;
    }
    const now = ctx.now();
    let fresh: string[] = [];
    if (mode === "base") {
      // Silent, but remember what the baseline already showed after the reference time.
      for (const i of parsed.items) {
        if (i.received <= now + MAX_CLOCK_SKEW_MS && i.received >= reference!) {
          seen.add(idDigest(i.id));
          // Never moves back: not across pages, not across a continuation, not when the clock steps back, and never below a
          // receive time stamped ahead of this clock.
          seenUntil = Math.max(seenUntil ?? 0, now, i.received);
        }
      }
    } else {
      fresh = parsed.items.filter(i => i.received <= now + MAX_CLOCK_SKEW_MS && i.received >= reference! &&
        i.received >= now - MAX_NEW_AGE_MS && !seen.has(idDigest(i.id))).map(i => i.id);
    }
    if (ids.size > 0 && ids.size + fresh.length > MAX_PAGE_IDS) {
      return buildPage(graphCursor(mode, url, reference, seen, seenUntil, now), ids, true);
    }
    for (const id of fresh) ids.add(id);
    if (parsed.next) {
      url = parsed.next;
      continue;
    }
    // The baseline is complete. Only messages received at or after the frozen reference time count as new.
    return buildPage(graphCursor("delta", parsed.delta!, reference, seen, seenUntil, now), ids);
  }
  return buildPage(graphCursor(mode, url, reference, seen, seenUntil, ctx.now()), ids, true);
}

/** An actual expiry from Graph, bounded to something believable. */
export function parseExpiry(value: unknown, now: number): Date {
  const ms = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || ms <= now || ms > now + MAX_REMOTE_EXPIRY_MS) throw bad();
  return new Date(ms);
}

const SUBSCRIPTIONS = GRAPH_ORIGIN + "/v1.0/subscriptions";
const SUBSCRIPTION_ID = /^[A-Za-z0-9_=.-]{1,512}$/;
export const validSubscriptionId = (v: unknown): v is string => typeof v === "string" && SUBSCRIPTION_ID.test(v);
const requestedExpiry = (now: number) => new Date(now + GRAPH_LIFETIME_MS).toISOString();

export interface CreateParams { notificationUrl: string; clientState: string }

/** Creates the subscription. Graph validates `notificationUrl` during this very request. */
export function createSubscription(ctx: GraphContext, p: CreateParams) {
  return ctx.step.run(async ({ creds }) => {
    const { json } = await providerRequest({
      method: "POST", url: SUBSCRIPTIONS, token: creds.accessToken ?? "", signal: ctx.signal, fetchImpl: ctx.fetchImpl,
      body: {
        changeType: "created", notificationUrl: p.notificationUrl, lifecycleNotificationUrl: p.notificationUrl,
        resource: GRAPH_RESOURCE, expirationDateTime: requestedExpiry(ctx.now()), clientState: p.clientState,
        latestSupportedTlsVersion: "v1_2",
      },
    });
    if (!isRecord(json) || !validSubscriptionId(json.id)) throw bad();
    return { id: json.id, expiry: parseExpiry(json.expirationDateTime, ctx.now()) };
  });
}

/** PATCH renew. Returns the ACTUAL expiry. `null` when the subscription no longer exists. */
export async function renewSubscription(ctx: GraphContext, id: string): Promise<Date | null> {
  if (!validSubscriptionId(id)) throw bad();
  return ctx.step.run(async ({ creds }) => {
    try {
      const { json } = await providerRequest({
        method: "PATCH", url: `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`, token: creds.accessToken ?? "", signal: ctx.signal,
        fetchImpl: ctx.fetchImpl, body: { expirationDateTime: requestedExpiry(ctx.now()) },
      });
      if (!isRecord(json) || (json.id !== undefined && json.id !== id)) throw bad();
      return parseExpiry(json.expirationDateTime, ctx.now());
    } catch (e) {
      if (e instanceof ProviderStatusError && e.status === 404) return null;
      throw e;
    }
  });
}

/** Current actual expiry, or `null` when the subscription is gone. */
export async function readSubscription(ctx: GraphContext, id: string): Promise<Date | null> {
  if (!validSubscriptionId(id)) throw bad();
  return ctx.step.run(async ({ creds }) => {
    try {
      const { json } = await providerRequest({
        method: "GET", url: `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`, token: creds.accessToken ?? "", signal: ctx.signal, fetchImpl: ctx.fetchImpl,
      });
      if (!isRecord(json) || json.id !== id) throw bad();
      return parseExpiry(json.expirationDateTime, ctx.now());
    } catch (e) {
      if (e instanceof ProviderStatusError && e.status === 404) return null;
      throw e;
    }
  });
}

/** Deletes a subscription with a token from a stepper. 404 is success: it is already gone. */
export async function deleteSubscription(token: string, id: string, signal: AbortSignal, fetchImpl?: FetchFn) {
  if (!validSubscriptionId(id)) throw bad();
  try {
    await providerRequest({ method: "DELETE", url: `${SUBSCRIPTIONS}/${encodeURIComponent(id)}`, token, signal, fetchImpl });
  } catch (e) {
    if (!(e instanceof ProviderStatusError && e.status === 404)) throw e;
  }
}
