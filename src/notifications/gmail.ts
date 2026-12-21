/**
 * Gmail polling through users.history with bounded paging and silent baselines, plus the users.watch lifecycle.
 *
 * Only message IDs reach the repository, as `<account_id>:<gmail id>`. A first sync and a 404 (history expired) both take
 * the current historyId from the profile and report nothing. Push never supplies cursor state.
 */
import { AdapterError } from "../adapters/errors.js";
import type { Page } from "../db/notifications.js";
import { buildPage, validHistoryId, validPageToken, type GmailCursor } from "./cursor.js";
import { GMAIL_ORIGIN, isRecord, providerRequest, ProviderStatusError, type FetchFn } from "./http.js";
import { MAX_PAGE_IDS, MAX_PAGE_REQUESTS, MAX_REMOTE_EXPIRY_MS } from "./limits.js";
import type { Stepper } from "./types.js";

const BASE = GMAIL_ORIGIN + "/gmail/v1/users/me/";
const GMAIL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_RECORDS = 500;
const MAX_SCANNED = 20_000;
const bad = () => new AdapterError("provider_error");

export interface GmailContext { step: Stepper; signal: AbortSignal; fetchImpl?: FetchFn }

function get(ctx: GmailContext, name: string, params: Record<string, string>) {
  const url = BASE + name + (Object.keys(params).length ? "?" + new URLSearchParams(params).toString() : "");
  return ctx.step.run(async ({ account, creds }) => ({
    accountId: account.accountId,
    json: (await providerRequest({ method: "GET", url, token: creds.accessToken ?? "", signal: ctx.signal, fetchImpl: ctx.fetchImpl })).json,
  }));
}

async function baseline(ctx: GmailContext): Promise<Page> {
  const { json } = await get(ctx, "profile", {});
  if (!isRecord(json) || !validHistoryId(json.historyId)) throw bad();
  return buildPage({ p: "gmail", h: json.historyId }, []);
}

function parseHistory(json: unknown, accountId: string) {
  if (!isRecord(json) || !validHistoryId(json.historyId)) throw bad();
  if (json.nextPageToken !== undefined && !validPageToken(json.nextPageToken)) throw bad();
  const records = json.history ?? [];
  if (!Array.isArray(records) || records.length > MAX_RECORDS) throw bad();
  const ids = new Set<string>();
  let scanned = 0;
  for (const record of records) {
    if (!isRecord(record)) throw bad();
    const added = record.messagesAdded ?? [];
    if (!Array.isArray(added) || (scanned += added.length) > MAX_SCANNED) throw new AdapterError("too_large");
    for (const entry of added) {
      const message = isRecord(entry) ? entry.message : undefined;
      if (!isRecord(message) || typeof message.id !== "string" || !GMAIL_ID.test(message.id)) throw bad();
      // The query already restricts to INBOX. Refuse anything that says otherwise.
      if (message.labelIds !== undefined && (!Array.isArray(message.labelIds) || !message.labelIds.includes("INBOX"))) continue;
      ids.add(accountId + ":" + message.id);
    }
  }
  return { ids: [...ids], next: json.nextPageToken as string | undefined, historyId: json.historyId };
}

export async function gmailFetch(ctx: GmailContext, cursor: GmailCursor | undefined): Promise<Page> {
  if (!cursor) return baseline(ctx);
  const start = cursor.h;
  let token = cursor.t;
  let skip = cursor.s ?? 0;
  const collected = new Set<string>();
  for (let request = 0; request < MAX_PAGE_REQUESTS; request++) {
    let parsed;
    try {
      const { accountId, json } = await get(ctx, "history", {
        startHistoryId: start, historyTypes: "messageAdded", labelId: "INBOX", maxResults: "100",
        ...(token === undefined ? {} : { pageToken: token }),
      });
      parsed = parseHistory(json, accountId);
    } catch (e) {
      // history.list answers 404 when the start ID is too old. Resync from the profile, silently.
      if (e instanceof ProviderStatusError && e.status === 404) return baseline(ctx);
      throw e;
    }
    let ids = parsed.ids;
    if (skip) {
      // Resuming inside an oversized page. A shorter page than before means it changed: begin again.
      if (skip > ids.length) return baseline(ctx);
      ids = ids.slice(skip);
      skip = 0;
    }
    const resumeAt = request === 0 ? (cursor.s ?? 0) : 0;
    if (collected.size > 0 && collected.size + ids.length > MAX_PAGE_IDS) {
      // Not consumed: the next call starts at this page.
      return buildPage({ p: "gmail", h: start, ...(token === undefined ? {} : { t: token }) }, collected, true);
    }
    if (ids.length > MAX_PAGE_IDS) {
      // One page above the cap. Hand out 500 and remember how far into it we got.
      return buildPage({ p: "gmail", h: start, ...(token === undefined ? {} : { t: token }), s: resumeAt + MAX_PAGE_IDS },
        ids.slice(0, MAX_PAGE_IDS), true);
    }
    for (const id of ids) collected.add(id);
    if (!parsed.next) {
      const next = BigInt(parsed.historyId) > BigInt(start) ? parsed.historyId : start;
      return buildPage({ p: "gmail", h: next }, collected);
    }
    token = parsed.next;
  }
  return buildPage({ p: "gmail", h: start, ...(token === undefined ? {} : { t: token }) }, collected, true);
}

/** Absolute actual expiry from a provider's millisecond timestamp, bounded to something believable. */
export function parseExpiryMs(value: unknown, now: number): Date {
  const ms = typeof value === "string" && /^\d{10,16}$/.test(value) ? Number(value) : typeof value === "number" ? value : NaN;
  if (!Number.isSafeInteger(ms) || ms <= now || ms > now + MAX_REMOTE_EXPIRY_MS) throw bad();
  return new Date(ms);
}

/** users.watch. Returns the ACTUAL expiry. The caller records it with `repository.watch`. */
export async function gmailWatch(ctx: GmailContext, topic: string, now: () => number): Promise<Date> {
  return ctx.step.run(async ({ creds }) => {
    const { json } = await providerRequest({
      method: "POST", url: BASE + "watch", token: creds.accessToken ?? "", signal: ctx.signal, fetchImpl: ctx.fetchImpl,
      body: { topicName: topic, labelIds: ["INBOX"], labelFilterBehavior: "INCLUDE" },
    });
    if (!isRecord(json)) throw bad();
    return parseExpiryMs(json.expiration, now());
  });
}

/** users.stop for a claimed tombstone. The token comes from the cleanup stepper, never from a job. */
export async function gmailStop(token: string, signal: AbortSignal, fetchImpl?: FetchFn) {
  await providerRequest({ method: "POST", url: BASE + "stop", token, signal, fetchImpl });
}
