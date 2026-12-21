import { createHash } from "node:crypto";
import { AdapterError, toAdapterError } from "./errors.js";
import { attachmentJsonLimit, decodeBase64Bounded, resolveMaxBytes } from "../attachments/limits.js";
import { buildGmailFilters } from "./gmail-query.js";
import {
  isRawAttachmentId,
  type PayloadContent,
  asRecord,
  decodeHtmlEntities,
  decodeMimeWords,
  parseAddressList,
  plainText,
  readHeaders,
  readPayload,
} from "./gmail-mime.js";
import {
  GMAIL_CONCURRENCY,
  dateBounds,
  decodeCursor,
  encodeCursor,
  getJson,
  resolveLimit,
  type CursorScope,
  type FetchFn,
  type GetJsonOptions,
  type DateBounds,
} from "./read.js";
import {
  NotImplementedError,
  type Account,
  type AdapterCredentials,
  type Address,
  type AttachmentContent,
  type AttachmentReadOptions,
  type Draft,
  type DraftInput,
  type DraftSnapshot,
  type SendResult,
  type MailAdapter,
  type Message,
  type MessageSummary,
  type SearchQuery,
  type SearchResult,
} from "./types.js";

const HANDLE = /^mb1\.[A-Za-z0-9_-]{43}$/;

function publicId(account: Account, messageId: string, file: PayloadContent["attachments"][number]): string {
  if (file.partId === undefined) return file.rawId;
  const identity = JSON.stringify([account.accountId, messageId, file.partId]);
  return "mb1." + createHash("sha256").update(identity).digest("base64url");
}

/** The only Gmail endpoint this adapter talks to. Nothing caller-supplied can change host or user. */
const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
/** Gmail message and thread IDs are short hex strings; anything else is refused before a request. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Access tokens are sent in a header: printable ASCII only, so a token can never inject a header. */
const TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SUMMARY_HEADERS = ["From", "To", "Subject", "Date", "Content-Type"] as const;
const MAX_SUBJECT_CHARS = 1000;
const MAX_SNIPPET_CHARS = 1000;
const FOLDER_LABELS = ["INBOX", "SENT", "DRAFT", "SPAM", "TRASH"] as const;

export interface GmailAdapterOptions {
  /** Replaces the global `fetch`. Tests inject a synthetic one; production leaves it unset. */
  fetchImpl?: FetchFn;
}

/**
 * Gmail adapter over the Gmail REST API with a caller-supplied access token (`fetch` only, no SDK).
 * Scopes: onboarding (src/oauth) requests only `gmail.readonly` (plus `openid` for the identity lookup). That is all the
 * read path needs. Drafts and sending (P1) will need `gmail.modify` / `gmail.send`, which means a new consent for every
 * connected mailbox. Every Gmail scope that reads mail is restricted: public use needs Google verification.
 * Tokens: the adapter only receives an access token; refresh happens in `CredentialService` (src/oauth/refresh.ts).
 * Drafts are built as RFC 822 MIME (nodemailer's MailComposer) and sent base64url-encoded.
 * Message size limit: 25 MB including attachments.
 *
 * Implemented: search, getMessage, getAttachment. All are read-only and accept an AbortSignal. Everything else is still a stub.
 */
export class GmailAdapter implements MailAdapter {
  readonly provider = "gmail" as const;
  private readonly fetchImpl: FetchFn | undefined;

  constructor(options: GmailAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl;
  }

  /**
   * users.messages.list (IDs) then users.messages.get(format=metadata), at most 5 requests in flight.
   * Aborting `signal` stops the active requests and starts no queued detail request.
   */
  async search(account: Account, creds: AdapterCredentials, q: SearchQuery, signal?: AbortSignal): Promise<SearchResult> {
    try {
      const token = this.authorize(account, creds);
      const limit = resolveLimit(q.limit);
      const filters = buildGmailFilters(q);
      const bounds = dateBounds(q.since, q.until);
      const scope: CursorScope = { provider: "gmail", accountId: account.accountId, query: q };
      const continuation = q.cursor === undefined ? undefined : decodeCursor(q.cursor, scope);

      const params = new URLSearchParams({ maxResults: String(limit), fields: "messages(id,threadId),nextPageToken" });
      if (filters.q !== undefined) params.set("q", filters.q);
      if (filters.labelId !== undefined) params.set("labelIds", filters.labelId);
      if (filters.includeSpamTrash) params.set("includeSpamTrash", "true");
      if (continuation !== undefined) params.set("pageToken", continuation.value);

      const list = asRecord(await this.get(`/messages?${params.toString()}`, token, signal));
      if (list === undefined) throw new AdapterError("provider_error");
      if (list.messages !== undefined && !Array.isArray(list.messages)) throw new AdapterError("provider_error");
      const entries = (list.messages as unknown[] | undefined) ?? [];
      // More IDs than `maxResults` is unusable: cutting the list would make `nextPageToken` skip the extras.
      if (entries.length > limit) throw new AdapterError("provider_error");
      const ids = entries.map((entry) => {
        const id = asRecord(entry)?.id;
        if (typeof id !== "string" || !ID.test(id)) throw new AdapterError("provider_error");
        return id;
      });

      const nextPageToken = list.nextPageToken;
      let nextCursor: string | undefined;
      if (nextPageToken !== undefined && nextPageToken !== "") {
        if (typeof nextPageToken !== "string") throw new AdapterError("provider_error");
        nextCursor = encodeCursor(scope, { kind: "pageToken", value: nextPageToken });
      }

      const found = await mapBounded(
        ids,
        GMAIL_CONCURRENCY,
        async (id) => {
          try {
            const detail = new URLSearchParams({ format: "metadata" });
            for (const name of SUMMARY_HEADERS) detail.append("metadataHeaders", name);
            return toSummary(
              account,
              await this.get(`/messages/${encodeURIComponent(id)}?${detail.toString()}`, token, signal),
              id,
              q,
            );
          } catch (err) {
            // A message deleted between the list and the detail request is skipped, not an error.
            if (toAdapterError(err).code === "not_found") return undefined;
            throw err;
          }
        },
        () => signal?.aborted === true,
      );
      if (signal?.aborted) throw new AdapterError("provider_error");

      const result: SearchResult = {
        messages: found.filter((m): m is MessageSummary => m !== undefined && withinBounds(m.date, bounds)),
      };
      if (nextCursor !== undefined) result.nextCursor = nextCursor;
      return result;
    } catch (err) {
      throw toAdapterError(err);
    }
  }

  /** users.messages.get(format=full), walking the payload tree. Attachment content is never fetched. */
  async getMessage(account: Account, creds: AdapterCredentials, providerId: string, signal?: AbortSignal): Promise<Message> {
    try {
      const token = this.authorize(account, creds);
      if (typeof providerId !== "string" || !ID.test(providerId)) throw new AdapterError("not_found");

      const raw = await this.get(`/messages/${encodeURIComponent(providerId)}?format=full`, token, signal);
      const common = parseCommon(raw, providerId);
      const content = readPayload(common.payload, true);
      const summary = summaryFields(account, common, content.attachments.some((a) => !a.meta.isInline));

      const message: Message = {
        ...summary,
        cc: parseAddressList(common.headers.get("cc")),
        bodyText: content.text ?? "",
        attachments: content.attachments.map((file) => ({
          ...file.meta,
          attachmentId: publicId(account, providerId, file),
        })),
        flags: { read: !common.labels.has("UNREAD"), flagged: common.labels.has("STARRED") },
      };
      if (content.html !== undefined) message.bodyHtml = content.html;
      return message;
    } catch (err) {
      throw toAdapterError(err);
    }
  }

  /**
   * File attachment content in two bounded reads, both `GET` only:
   *
   * 1. Resolve the scoped handle against a fresh, unique part in users.messages.get(format=full).
   *    Only parts lacking partId use exact raw IDs. Gmail can rotate the download ID on every read.
   * 2. `users.messages.attachments.get`, whose JSON is cut off at the base64 size of `maxBytes` plus a fixed
   *    overhead before it is buffered. The decoded size is then checked strictly against `maxBytes` and against
   *    the size Gmail reports.
   *
   * An attached message (`message/rfc822`) is not a plain file and is `unsupported_content`.
   */
  async getAttachment(
    account: Account,
    creds: AdapterCredentials,
    providerId: string,
    attachmentId: string,
    options: AttachmentReadOptions = {},
  ): Promise<AttachmentContent> {
    try {
      const token = this.authorize(account, creds);
      if (typeof providerId !== "string" || !ID.test(providerId)) throw new AdapterError("not_found");
      if (typeof attachmentId !== "string" || (!HANDLE.test(attachmentId) && !isRawAttachmentId(attachmentId))) {
        throw new AdapterError("not_found");
      }
      const maxBytes = resolveMaxBytes(options.maxBytes);
      const { signal } = options;
      const messagePath = `/messages/${encodeURIComponent(providerId)}`;

      const message = asRecord(await this.get(`${messagePath}?format=full`, token, signal));
      const payload = asRecord(message?.payload);
      if (message === undefined || payload === undefined || message.id !== providerId) throw new AdapterError("provider_error");
      const matches = readPayload(payload, false).attachments.filter(
        (file) => publicId(account, providerId, file) === attachmentId,
      );
      const file = matches[0];
      if (matches.length !== 1 || !file) throw new AdapterError("not_found");
      const { meta, rawId } = file;
      if (meta.mimeType === "message/rfc822") throw new AdapterError("unsupported_content");
      // The declared size is only a claim, but a declared oversize is refused without a second request.
      if (meta.sizeBytes > maxBytes) throw new AdapterError("too_large");

      const body = asRecord(
        await this.get(`${messagePath}/attachments/${encodeURIComponent(rawId)}`, token, signal, attachmentJsonLimit(maxBytes)),
      );
      if (body === undefined || (body.attachmentId !== undefined && body.attachmentId !== rawId)) {
        throw new AdapterError("provider_error");
      }
      const reported = body.size;
      if (reported !== undefined && (typeof reported !== "number" || !Number.isSafeInteger(reported) || reported < 0)) {
        throw new AdapterError("provider_error");
      }
      const bytes = decodeBase64Bounded(body.data, "base64url", maxBytes);
      if (reported !== undefined && reported !== bytes.length) throw new AdapterError("provider_error");
      return { meta: { ...meta, attachmentId, sizeBytes: bytes.length }, bytes };
    } catch (err) {
      throw toAdapterError(err);
    }
  }
  // TODO(P1): users.drafts.create with raw MIME; keep threadId for replies
  async createDraft(_a: Account, _c: AdapterCredentials, _i: DraftInput): Promise<Draft> {
    throw new NotImplementedError(this.provider, "createDraft");
  }
  async getDraft(_a: Account, _c: AdapterCredentials, _id: string, _signal?: AbortSignal): Promise<DraftSnapshot> {
    throw new NotImplementedError(this.provider, "getDraft");
  }
  // TODO(P1): submit the approved raw MIME bytes only
  async sendDraft(_a: Account, _c: AdapterCredentials, _approved: DraftSnapshot, _signal?: AbortSignal): Promise<SendResult> {
    throw new NotImplementedError(this.provider, "sendDraft");
  }
  async health(_a: Account, _c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    throw new NotImplementedError(this.provider, "health");
  }

  /** Checks the account and credentials before any request is built. Returns the access token. */
  private authorize(account: Account, creds: AdapterCredentials): string {
    if (account.provider !== "gmail") throw new AdapterError("provider_error");
    // Delegated or shared mailboxes need a different API path and consent model: not supported yet.
    if (account.mailboxType === "shared") throw new AdapterError("not_implemented");
    const token = creds.accessToken;
    if (typeof token !== "string" || !TOKEN.test(token)) throw new AdapterError("auth_expired");
    return token;
  }

  private get(pathAndQuery: string, token: string, signal?: AbortSignal, maxBytes?: number): Promise<unknown> {
    const options: GetJsonOptions = {};
    if (this.fetchImpl !== undefined) options.fetchImpl = this.fetchImpl;
    if (signal !== undefined) options.signal = signal;
    if (maxBytes !== undefined) options.maxBytes = maxBytes;
    return getJson(`${BASE}${pathAndQuery}`, token, options);
  }
}

/**
 * Exact date check on a summary date. The list query is only approximate at the second, so the bounds
 * (`since` inclusive, `until` inclusive to its second or whole day) are enforced on what comes back.
 */
function withinBounds(date: string, bounds: DateBounds): boolean {
  const ms = Date.parse(date);
  if (bounds.sinceSec !== undefined && ms < bounds.sinceSec * 1000) return false;
  if (bounds.untilExclusiveSec !== undefined && ms >= bounds.untilExclusiveSec * 1000) return false;
  return true;
}

/**
 * Runs `fn` over `items` with at most `limit` calls in flight. Results keep input order; the first failure
 * or `stopped()` stops new work. With `stopped()` true, unstarted items stay `undefined`: the caller must
 * treat that as a failure.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  stopped: () => boolean = () => false,
): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (failure === undefined && !stopped()) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await fn(items[index] as T);
      } catch (error) {
        failure ??= { error };
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure !== undefined) throw failure.error;
  return results;
}

// ---------------------------------------------------------------------------
// Response normalization
// ---------------------------------------------------------------------------

interface CommonFields {
  id: string;
  threadId?: string;
  labels: Set<string>;
  headers: Map<string, string>;
  payload: Record<string, unknown>;
  date: string;
  snippet: string;
}

function parseCommon(raw: unknown, expectedId: string): CommonFields {
  const msg = asRecord(raw);
  const payload = asRecord(msg?.payload);
  if (msg === undefined || payload === undefined || msg.id !== expectedId) throw new AdapterError("provider_error");

  const labels = new Set<string>();
  if (msg.labelIds !== undefined) {
    if (!Array.isArray(msg.labelIds)) throw new AdapterError("provider_error");
    for (const label of msg.labelIds as unknown[]) if (typeof label === "string") labels.add(label);
  }
  const headers = readHeaders(payload);
  const common: CommonFields = {
    id: expectedId,
    labels,
    headers,
    payload,
    date: dateOf(msg.internalDate, headers.get("date")),
    snippet: typeof msg.snippet === "string" ? plainText(decodeHtmlEntities(msg.snippet), MAX_SNIPPET_CHARS) : "",
  };
  if (msg.threadId !== undefined) {
    if (typeof msg.threadId !== "string" || !ID.test(msg.threadId)) throw new AdapterError("provider_error");
    common.threadId = msg.threadId;
  }
  return common;
}

/** ISO 8601 UTC from Gmail's `internalDate` (epoch milliseconds), falling back to the Date header. */
function dateOf(internalDate: unknown, header: string | undefined): string {
  if (typeof internalDate === "string" && /^\d{1,15}$/.test(internalDate)) {
    return new Date(Number(internalDate)).toISOString();
  }
  const parsed = header === undefined ? Number.NaN : Date.parse(header);
  if (Number.isNaN(parsed)) throw new AdapterError("provider_error");
  return new Date(parsed).toISOString();
}

function summaryFields(account: Account, common: CommonFields, hasAttachment: boolean): MessageSummary {
  const from: Address | undefined = parseAddressList(common.headers.get("from"))[0];
  const folder = FOLDER_LABELS.find((label) => common.labels.has(label));
  const summary: MessageSummary = {
    messageId: `${account.accountId}:${common.id}`,
    accountId: account.accountId,
    to: parseAddressList(common.headers.get("to")),
    date: common.date,
    subject: plainText(decodeMimeWords(common.headers.get("subject") ?? ""), MAX_SUBJECT_CHARS),
    snippet: common.snippet,
    hasAttachment,
    untrusted: true,
  };
  if (common.threadId !== undefined) summary.threadId = common.threadId;
  if (folder !== undefined) summary.folder = folder;
  if (from !== undefined) summary.from = from;
  return summary;
}

/**
 * Summary from a `format=metadata` response. Gmail may omit the part tree there, so when no parts are
 * present a top-level multipart/mixed content type counts as "has attachment". A search that filtered on
 * `hasAttachment` is authoritative, because Gmail applied that filter itself.
 */
function toSummary(account: Account, raw: unknown, expectedId: string, q: SearchQuery): MessageSummary {
  const common = parseCommon(raw, expectedId);
  let hasAttachment: boolean;
  if (q.hasAttachment !== undefined) {
    hasAttachment = q.hasAttachment;
  } else if (Array.isArray(common.payload.parts)) {
    hasAttachment = readPayload(common.payload, false).attachments.some((a) => !a.meta.isInline);
  } else {
    const type = (common.headers.get("content-type") ?? String(common.payload.mimeType ?? "")).toLowerCase();
    hasAttachment = type.startsWith("multipart/mixed");
  }
  return summaryFields(account, common, hasAttachment);
}
