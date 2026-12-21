import { createGraphDraft, readGraphDraft, sendGraphDraft } from "./m365-draft.js";
import { AdapterError, toAdapterError } from "./errors.js";
import { attachmentJsonLimit, resolveMaxBytes } from "../attachments/limits.js";
import { buildAttachmentUrl, buildMessageUrl, buildSearchRequest, nextCursorFor, type PageFilter } from "./m365-query.js";
import { isRead, toFileAttachmentContent, toFullMessage, toSummary } from "./m365-normalize.js";
import { getJson, resolveLimit, type FetchFn, type GetJsonOptions } from "./read.js";
import {
  NotImplementedError,
  type Account,
  type AdapterCredentials,
  type AttachmentContent,
  type AttachmentReadOptions,
  type Draft,
  type DraftInput,
  type DraftSnapshot,
  type SendResult,
  type MailAdapter,
  type Message,
  type SearchQuery,
  type SearchResult,
} from "./types.js";

/**
 * Microsoft 365 adapter (Microsoft Graph).
 * Writes require separate own-mailbox OAuth consent.
 * Tokens: the adapter only receives an access token; refresh happens in `CredentialService` (src/oauth/refresh.ts).
 * Shared mailboxes are addressed as /users/{address}/... instead of /me/...
 * Attachments > 3 MB must use createUploadSession.
 *
 * Read path (search, getMessage, getAttachment): GET only, against graph.microsoft.com/v1.0 through the shared
 * `getJson`, with the access token supplied per call. Request building is in m365-query.ts (see
 * its header for how mixed search filters are handled), normalization in m365-normalize.ts.
 * Nothing is logged. Attachment content is requested only by getAttachment.
 */
export class M365Adapter implements MailAdapter {
  readonly provider = "m365" as const;
  private readonly fetchImpl: FetchFn | undefined;

  /** `fetchImpl` is for tests; production uses the global `fetch`. */
  constructor(options: { fetchImpl?: FetchFn } = {}) {
    this.fetchImpl = options.fetchImpl;
  }

  private getOptions(signal?: AbortSignal, maxBytes?: number): GetJsonOptions {
    const options: GetJsonOptions = {};
    if (this.fetchImpl !== undefined) options.fetchImpl = this.fetchImpl;
    if (signal !== undefined) options.signal = signal;
    if (maxBytes !== undefined) options.maxBytes = maxBytes;
    return options;
  }

  async search(account: Account, creds: AdapterCredentials, q: SearchQuery, signal?: AbortSignal): Promise<SearchResult> {
    try {
      const request = buildSearchRequest(account, q);
      const json = await getJson(request.url, creds.accessToken ?? "", this.getOptions(signal));
      if (typeof json !== "object" || json === null || Array.isArray(json)) throw new AdapterError("provider_error");
      const page = json as Record<string, unknown>;
      const items = page.value;
      // More items than `$top` asked for is unusable: the continuation would skip the extras.
      if (!Array.isArray(items) || items.length > resolveLimit(q.limit)) throw new AdapterError("provider_error");
      const messages = items
        .map((item) => ({ item, summary: toSummary(account.accountId, item) }))
        .filter(({ item, summary }) => matchesPageFilter(request.pageFilter, summary.date, summary.hasAttachment, item))
        .map(({ summary }) => summary);
      const nextCursor = nextCursorFor(request, page["@odata.nextLink"]);
      return nextCursor === undefined ? { messages } : { messages, nextCursor };
    } catch (err) {
      throw toAdapterError(err);
    }
  }

  async getMessage(account: Account, creds: AdapterCredentials, providerId: string, signal?: AbortSignal): Promise<Message> {
    try {
      const url = buildMessageUrl(account, providerId);
      const json = await getJson(url, creds.accessToken ?? "", this.getOptions(signal));
      return toFullMessage(account.accountId, json, providerId);
    } catch (err) {
      throw toAdapterError(err);
    }
  }
  /**
   * File attachment content in one bounded `GET {mailbox}/messages/{id}/attachments/{attachmentId}`, for `me` or a
   * shared mailbox. The provider scopes the attachment to the message in the URL; the response must be a
   * plain `fileAttachment` with exactly the requested ID. The JSON is cut off at the base64 size of `maxBytes`
   * plus a fixed overhead before it is buffered, and the decoded size is checked strictly against `maxBytes`.
   */
  async getAttachment(
    account: Account,
    creds: AdapterCredentials,
    providerId: string,
    attachmentId: string,
    options: AttachmentReadOptions = {},
  ): Promise<AttachmentContent> {
    try {
      const maxBytes = resolveMaxBytes(options.maxBytes);
      const url = buildAttachmentUrl(account, providerId, attachmentId);
      const json = await getJson(url, creds.accessToken ?? "", this.getOptions(options.signal, attachmentJsonLimit(maxBytes)));
      return toFileAttachmentContent(json, attachmentId, maxBytes);
    } catch (err) {
      throw toAdapterError(err);
    }
  }
  async createDraft(a: Account, c: AdapterCredentials, input: DraftInput): Promise<Draft> {
    const signal = AbortSignal.timeout(30_000);
    return createGraphDraft(a, c.accessToken ?? "", input, { fetchImpl: this.fetchImpl, signal });
  }

  async getDraft(a: Account, c: AdapterCredentials, id: string, signal?: AbortSignal): Promise<DraftSnapshot> {
    return readGraphDraft(a, c.accessToken ?? "", id, { fetchImpl: this.fetchImpl, signal });
  }

  async sendDraft(a: Account, c: AdapterCredentials, approved: DraftSnapshot, signal?: AbortSignal): Promise<SendResult> {
    return sendGraphDraft(a, c.accessToken ?? "", approved, { fetchImpl: this.fetchImpl, signal });
  }

  async health(_a: Account, _c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    throw new NotImplementedError(this.provider, "health");
  }
}

/** Text-mode searches cannot ask Graph for these constraints, so each returned item is checked here. */
function matchesPageFilter(filter: PageFilter, date: string, hasAttachment: boolean, raw: unknown): boolean {
  const ms = Date.parse(date);
  if (filter.sinceMs !== undefined && ms < filter.sinceMs) return false;
  if (filter.untilExclusiveMs !== undefined && ms >= filter.untilExclusiveMs) return false;
  if (filter.unread !== undefined && isRead(raw) === filter.unread) return false;
  if (filter.hasAttachment !== undefined && hasAttachment !== filter.hasAttachment) return false;
  return true;
}
