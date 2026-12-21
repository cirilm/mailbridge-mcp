/** Provider-neutral mail model shared by all adapters. */

export type Provider = "m365" | "gmail" | "imap";
export type SendPolicy = "draft_only" | "confirm";

export type WriteCapability = "draft" | "send" | "organize";

export interface Account {
  organizeEnabled?: boolean;
  consentRevision?: string;
  /** Verified grants only. Missing or empty denies all writes, independent of send policy. */
  grantedCapabilities?: readonly WriteCapability[];
  accountId: string;
  userId: string;
  provider: Provider;
  address: string;
  label: string;
  mailboxType: "own" | "shared";
  sendPolicy: SendPolicy;
  isDefault: boolean;
  status: "ok" | "reauth_required" | "error";
}

export interface Address {
  name?: string;
  email: string;
}

export interface AttachmentMeta {
  attachmentId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  isInline: boolean;
}

export interface MessageSummary {
  /** `<account_id>:<provider_id>` */
  messageId: string;
  threadId?: string;
  accountId: string;
  folder?: string;
  from?: Address;
  to: Address[];
  date: string; // ISO 8601 UTC
  subject: string;
  snippet: string;
  hasAttachment: boolean;
  untrusted: true;
}

export interface Message extends MessageSummary {
  cc: Address[];
  bodyText: string;
  bodyHtml?: string;
  attachments: AttachmentMeta[];
  flags: { read: boolean; flagged: boolean };
}

export interface SearchQuery {
  query?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  until?: string;
  folder?: string;
  hasAttachment?: boolean;
  unread?: boolean;
  limit: number;
  cursor?: string;
}

export interface SearchResult {
  messages: MessageSummary[];
  nextCursor?: string;
}

export interface AttachmentContent {
  meta: AttachmentMeta;
  bytes: Buffer;
}

/** Bounds for one attachment read. Both are optional so older callers stay bounded by the defaults. */
export interface AttachmentReadOptions {
  /** Caller cancellation for the whole read. Once aborted, an adapter makes no further provider request and fails. */
  signal?: AbortSignal;
  /**
   * Strict cap on the decoded attachment size in bytes (1 to MAX_ATTACHMENT_BYTES, default MAX_ATTACHMENT_BYTES).
   * The provider response stream is cut off by a cap derived from it before anything is buffered; more than
   * `maxBytes` decoded bytes is `too_large`, never a truncated result.
   */
  maxBytes?: number;
}

export type AttachmentInput =
  | { kind: "inline"; filename: string; mimeType: string; contentBase64: string }
  | { kind: "file_ref"; fileRef: string }
  | { kind: "source"; sourceMessageId: string; attachmentId: string };

export interface DraftInput {
  to: Address[];
  cc?: Address[];
  bcc?: Address[];
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  attachments?: AttachmentInput[];
  replyToMessageId?: string;
  forwardMessageId?: string;
}

export interface Draft {
  draftId: string;
  accountId: string;
  /** Hash of recipients, subject, body and attachment hashes; binds Telegram approvals. */
  contentHash: string;
}

/** Internal only. Derive every field from the same complete provider read. Never log or persist. */
export type DraftSnapshot = Readonly<Draft & {
  from: Address;
  sender?: Address;
  headers?: readonly { name: string; value: string }[];
  replyTo?: readonly Address[];
  conversationId?: string;
  internetMessageId?: string;
  to: readonly Address[];
  cc: readonly Address[];
  bcc: readonly Address[];
  subject: string;
  bodyText?: string;
  bodyHtml?: string;
  attachments: readonly (AttachmentMeta & { sha256: string })[];
} & (
  | { provider: "gmail"; rawMime: Buffer; threadId?: string }
  | { provider: "imap"; rawMime: Buffer }
  | { provider: "m365"; changeKey: string }
)>;

/** Graph may acknowledge submission without returning a message ID. */
export interface SendResult {
  messageId?: string;
}

/** Credentials handed to an adapter for one call. Never logged. */
export interface AdapterCredentials {
  accessToken?: string;
  imapPassword?: string;
  username?: string;
  host?: string;
  port?: number;
  smtpHost?: string;
  smtpPort?: number;
}

export interface MailAdapter {
  readonly provider: Provider;
  /**
   * `signal` is caller cancellation for the whole read, separate from the search query and from the
   * per-request deadline. Once aborted, an adapter makes no further provider request and fails.
   */
  search(account: Account, creds: AdapterCredentials, q: SearchQuery, signal?: AbortSignal): Promise<SearchResult>;
  getMessage(account: Account, creds: AdapterCredentials, providerId: string, signal?: AbortSignal): Promise<Message>;
  /**
   * File attachments only. Verifies that `attachmentId` belongs to exactly the message `providerId` and fails
   * with `not_found` otherwise, `unsupported_content` for anything that is not a plain file (embedded
   * messages, cloud references) and `too_large` above `options.maxBytes`.
   */
  getAttachment(
    account: Account,
    creds: AdapterCredentials,
    providerId: string,
    attachmentId: string,
    options?: AttachmentReadOptions,
  ): Promise<AttachmentContent>;
  createDraft(account: Account, creds: AdapterCredentials, input: DraftInput): Promise<Draft>;
  getDraft(account: Account, creds: AdapterCredentials, draftId: string, signal?: AbortSignal): Promise<DraftSnapshot>;
  /** Submit once from the verified re-read. Never send by mutable draft ID alone or retry uncertain delivery. */
  sendDraft(account: Account, creds: AdapterCredentials, approved: DraftSnapshot, signal?: AbortSignal): Promise<SendResult>;
  health(account: Account, creds: AdapterCredentials): Promise<"ok" | "reauth_required" | "error">;
}

export class NotImplementedError extends Error {
  constructor(provider: Provider, op: string) {
    super(`${provider}: ${op} is not implemented yet`);
    this.name = "NotImplementedError";
  }
}
