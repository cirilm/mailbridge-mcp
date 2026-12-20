import {
  NotImplementedError,
  type Account,
  type AdapterCredentials,
  type AttachmentContent,
  type Draft,
  type DraftInput,
  type MailAdapter,
  type Message,
  type SearchQuery,
  type SearchResult,
} from "./types.js";

/**
 * Gmail adapter (googleapis).
 * Scopes: gmail.modify, gmail.send. Restricted scopes: public use needs Google verification.
 * Drafts are built as RFC 822 MIME (nodemailer's MailComposer) and sent base64url-encoded.
 * Message size limit: 25 MB including attachments.
 */
export class GmailAdapter implements MailAdapter {
  readonly provider = "gmail" as const;

  // TODO(P0): users.messages.list({ q }) + users.messages.get(format=metadata)
  async search(_a: Account, _c: AdapterCredentials, _q: SearchQuery): Promise<SearchResult> {
    throw new NotImplementedError(this.provider, "search");
  }
  // TODO(P0): users.messages.get(format=full), walk payload parts
  async getMessage(_a: Account, _c: AdapterCredentials, _id: string): Promise<Message> {
    throw new NotImplementedError(this.provider, "getMessage");
  }
  // TODO(P0): users.messages.attachments.get
  async getAttachment(_a: Account, _c: AdapterCredentials, _id: string, _att: string): Promise<AttachmentContent> {
    throw new NotImplementedError(this.provider, "getAttachment");
  }
  // TODO(P1): users.drafts.create with raw MIME; keep threadId for replies
  async createDraft(_a: Account, _c: AdapterCredentials, _i: DraftInput): Promise<Draft> {
    throw new NotImplementedError(this.provider, "createDraft");
  }
  async getDraft(_a: Account, _c: AdapterCredentials, _id: string): Promise<Draft> {
    throw new NotImplementedError(this.provider, "getDraft");
  }
  // TODO(P1): users.drafts.send
  async sendDraft(_a: Account, _c: AdapterCredentials, _id: string): Promise<{ messageId: string }> {
    throw new NotImplementedError(this.provider, "sendDraft");
  }
  async health(_a: Account, _c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    throw new NotImplementedError(this.provider, "health");
  }
}
