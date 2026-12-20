import { AdapterError } from "./errors.js";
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

/** Longest accepted `message_id`. Provider IDs are far shorter; this only bounds untrusted input. */
export const MAX_MESSAGE_ID_CHARS = 2048;

/**
 * `<account_id>:<provider_id>` → parts. Provider IDs may themselves contain ':'.
 * Anything malformed throws a fixed-message `not_found` AdapterError that never echoes the input.
 */
export function splitMessageId(messageId: string): { accountId: string; providerId: string } {
  const i = typeof messageId === "string" ? messageId.indexOf(":") : -1;
  if (
    i <= 0 ||
    i === messageId.length - 1 ||
    messageId.length > MAX_MESSAGE_ID_CHARS ||
    /[\u0000-\u001f\u007f]/.test(messageId)
  ) {
    throw new AdapterError("not_found");
  }
  return { accountId: messageId.slice(0, i), providerId: messageId.slice(i + 1) };
}

export function joinMessageId(accountId: string, providerId: string): string {
  return `${accountId}:${providerId}`;
}
