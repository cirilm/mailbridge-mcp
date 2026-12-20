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
 * Microsoft 365 adapter (Microsoft Graph).
 * Auth: @azure/msal-node, delegated scopes Mail.ReadWrite, Mail.Send, offline_access
 * (+ Mail.ReadWrite.Shared, Mail.Send.Shared for shared mailboxes).
 * Shared mailboxes are addressed as /users/{address}/... instead of /me/...
 * Attachments > 3 MB must use createUploadSession.
 */
export class M365Adapter implements MailAdapter {
  readonly provider = "m365" as const;

  // TODO(P0): GET {base}/messages?$search="..."&$top=..., map to MessageSummary
  async search(_a: Account, _c: AdapterCredentials, _q: SearchQuery): Promise<SearchResult> {
    throw new NotImplementedError(this.provider, "search");
  }
  // TODO(P0): GET {base}/messages/{id}?$expand=attachments($select=id,name,contentType,size,isInline)
  async getMessage(_a: Account, _c: AdapterCredentials, _id: string): Promise<Message> {
    throw new NotImplementedError(this.provider, "getMessage");
  }
  // TODO(P0): GET {base}/messages/{id}/attachments/{attId}/$value
  async getAttachment(_a: Account, _c: AdapterCredentials, _id: string, _att: string): Promise<AttachmentContent> {
    throw new NotImplementedError(this.provider, "getAttachment");
  }
  // TODO(P1): POST {base}/messages (draft), createReply/createForward; large files via upload session
  async createDraft(_a: Account, _c: AdapterCredentials, _i: DraftInput): Promise<Draft> {
    throw new NotImplementedError(this.provider, "createDraft");
  }
  async getDraft(_a: Account, _c: AdapterCredentials, _id: string): Promise<Draft> {
    throw new NotImplementedError(this.provider, "getDraft");
  }
  // TODO(P1): POST {base}/messages/{id}/send
  async sendDraft(_a: Account, _c: AdapterCredentials, _id: string): Promise<{ messageId: string }> {
    throw new NotImplementedError(this.provider, "sendDraft");
  }
  async health(_a: Account, _c: AdapterCredentials): Promise<"ok" | "reauth_required" | "error"> {
    throw new NotImplementedError(this.provider, "health");
  }
}
