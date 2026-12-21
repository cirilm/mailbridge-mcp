/**
 * Microsoft Graph delta polling and the subscription lifecycle.
 *
 * Delta: the first sync walks a short recent window silently and keeps only the state URL. Every continuation URL is
 * validated (exact HTTPS Graph origin, this user's inbox delta path, one state token) before it is stored or followed,
 * and redirects are never followed. Only IDs of messages received after the baseline reference time (and not older than
 * the dedup horizon) are reported, because delta also returns changes to old messages.
 *
 * Subscriptions: payloads are never trusted for mail data. A subscription asks for `created` only, without resource data.
 */
import { AdapterError } from "../adapters/errors.js";
import { isSafeGraphId } from "../adapters/m365-query.js";
import type { Page } from "../db/notifications.js";
import { buildPage, validateDeltaUrl, type GraphCursor } from "./cursor.js";
import { GRAPH_ORIGIN, isRecord, providerRequest, ProviderStatusError, type FetchFn } from "./http.js";
import {
  GRAPH_BASELINE_WINDOW_MS, GRAPH_LIFETIME_MS, GRAPH_SKEW_MS, MAX_NEW_AGE_MS, MAX_PAGE_IDS, MAX_PAGE_REQUESTS, MAX_REMOTE_EXPIRY_MS,
} from "./limits.js";
import type { Stepper } from "./types.js";

/** The one resource this engine subscribes to. Bindings and webhooks use exactly this string. */
export const GRAPH_RESOURCE = "me/mailFolders('inbox')/messages";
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

export async function graphFetch(ctx: GraphContext, cursor: GraphCursor | undefined): Promise<Page> {
  let mode: "base" | "delta" = cursor?.m ?? "base";
  let url = cursor?.u ?? initialUrl(ctx.now());
  let reference = cursor?.b;
  const ids = new Set<string>();
  for (let request = 0; request < MAX_PAGE_REQUESTS; request++) {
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
        mode = "base";
        reference = undefined;
        url = initialUrl(ctx.now());
        continue;
      }
      throw e;
    }
    const now = ctx.now();
    const fresh = mode === "base" ? [] : parsed.items.filter(i => Number.isFinite(i.received) &&
      i.received >= (reference ?? Infinity) && i.received >= now - MAX_NEW_AGE_MS).map(i => i.id);
    if (ids.size > 0 && ids.size + fresh.length > MAX_PAGE_IDS) {
      return buildPage({ p: "m365", m: mode, u: url, ...(reference === undefined ? {} : { b: reference }) }, ids, true);
    }
    for (const id of fresh) ids.add(id);
    if (parsed.next) {
      url = parsed.next;
      continue;
    }
    // Baseline completes here. Count messages from slightly before now as new to absorb clock skew.
    if (mode === "base") reference = now - GRAPH_SKEW_MS;
    return buildPage({ p: "m365", m: "delta", u: parsed.delta!, b: reference! }, ids);
  }
  return buildPage({ p: "m365", m: mode, u: url, ...(reference === undefined ? {} : { b: reference }) }, ids, true);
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

/** POST reauthorize. `false` when the subscription no longer exists. */
export async function reauthorizeSubscription(ctx: GraphContext, id: string): Promise<boolean> {
  if (!validSubscriptionId(id)) throw bad();
  return ctx.step.run(async ({ creds }) => {
    try {
      await providerRequest({
        method: "POST", url: `${SUBSCRIPTIONS}/${encodeURIComponent(id)}/reauthorize`, token: creds.accessToken ?? "",
        signal: ctx.signal, fetchImpl: ctx.fetchImpl,
      });
      return true;
    } catch (e) {
      if (e instanceof ProviderStatusError && e.status === 404) return false;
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
