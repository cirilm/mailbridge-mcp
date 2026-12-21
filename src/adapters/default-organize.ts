import { GmailOrganizationAdapter } from "./gmail-organize.js";
import { ImapOrganizationAdapter } from "./imap-organize.js";
import { M365OrganizationAdapter } from "./m365-organize.js";
import type { OrganizationAdapter } from "./organization.js";
import type { Provider } from "./types.js";

const adapters: Record<Provider, OrganizationAdapter> = {
  gmail: new GmailOrganizationAdapter(),
  m365: new M365OrganizationAdapter(),
  imap: new ImapOrganizationAdapter(),
};

/** Pass the exact store account and the full account-prefixed message ID.
 * Folder IDs (including Gmail add/remove entries) come from listFolders. */
export function organizationAdapterFor(provider: Provider): OrganizationAdapter {
  return adapters[provider];
}
