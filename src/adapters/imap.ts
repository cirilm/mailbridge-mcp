import {
  NotImplementedError,
  type Account,
  type AdapterCredentials,
  type AttachmentContent,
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
 * Generic IMAP/SMTP adapter (imapflow, nodemailer, mailparser). Planned for P2.
 * Drafts: APPEND to the Drafts folder (special-use \Drafts).
 * Send: SMTP via nodemailer, then APPEND a copy to \Sent unless the server does it (Gmail-style).
 * Connections are pooled per account with an idle timeout and per-host limits.
 */
export class ImapAdapter implements MailAdapter {
  readonly provider = "imap" as const;

  async search(_a: Account, _c: AdapterCredentials, _q: SearchQuery): Promise<SearchResult> {
    throw new NotImplementedError(this.provider, "search");
  }
  async getMessage(_a: Account, _c: AdapterCredentials, _id: string): Promise<Message> {
    throw new NotImplementedError(this.provider, "getMessage");
  }
  async getAttachment(_a: Account, _c: AdapterCredentials, _id: string, _att: string): Promise<AttachmentContent> {
    throw new NotImplementedError(this.provider, "getAttachment");
  }
  async createDraft(_a: Account, _c: AdapterCredentials, _i: DraftInput): Promise<Draft> {
    throw new NotImplementedError(this.provider, "createDraft");
  }
  async getDraft(_a: Account, _c: AdapterCredentials, _id: string, _signal?: AbortSignal): Promise<DraftSnapshot> {
    throw new NotImplementedError(this.provider, "getDraft");
  }
  async sendDraft(_a: Account, _c: AdapterCredentials, _approved: DraftSnapshot, _signal?: AbortSignal): Promise<SendResult> {
    throw new NotImplementedError(this.provider, "sendDraft");
  }
  async health(_a: Account, _c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    throw new NotImplementedError(this.provider, "health");
  }
}
