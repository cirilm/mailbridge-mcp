import { GmailAdapter } from "./gmail.js";
import { ImapAdapter } from "./imap.js";
import { M365Adapter } from "./m365.js";
import type { MailAdapter, Provider } from "./types.js";

const adapters: Record<Provider, MailAdapter> = {
  m365: new M365Adapter(),
  gmail: new GmailAdapter(),
  imap: new ImapAdapter(),
};

export function adapterFor(provider: Provider): MailAdapter {
  return adapters[provider];
}

/** `<account_id>:<provider_id>` → parts. Provider IDs may themselves contain ':'. */
export function splitMessageId(messageId: string): { accountId: string; providerId: string } {
  const i = messageId.indexOf(":");
  if (i <= 0 || i === messageId.length - 1) throw new Error(`Invalid message_id: ${messageId}`);
  return { accountId: messageId.slice(0, i), providerId: messageId.slice(i + 1) };
}

export function joinMessageId(accountId: string, providerId: string): string {
  return `${accountId}:${providerId}`;
}
