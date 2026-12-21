import type { Account } from "../adapters/types.js";
import type { ImapProvision } from "../adapters/imap.js";

// Private side table keyed by the exact account instance. Serialization and copies lose authority.
const verified = new WeakMap<Account, { user: string; id: string; address: string; settings: ImapProvision }>();

export function provision(a: Account): ImapProvision | undefined {
  const p = verified.get(a);
  if (p && a.provider === "imap" && a.mailboxType === "own" &&
      p.user === a.userId && p.id === a.accountId && p.address === a.address) return p.settings;
}

export function accountQuery(lock = false) {
  return `SELECT a.*, to_jsonb(p) AS provision FROM accounts a
  ${lock ? "INNER" : "LEFT"} JOIN imap_provisions p ON a.provider='imap' AND a.mailbox_type='own' AND a.auth_type='app_password'
    AND p.user_id=a.user_id AND p.account_id=a.account_id AND p.address=a.address
  WHERE a.user_id=$1`;
}

export function attachProvision(a: Account, p: Record<string, unknown> | null) {
  if (!p || p.user_id !== a.userId || p.account_id !== a.accountId || p.address !== a.address ||
      !p.verified_at || typeof p.username !== "string" || typeof p.host !== "string" ||
      (p.username_override !== true && p.username.toLowerCase() !== a.address)) return;
  verified.set(a, { user: a.userId, id: a.accountId, address: a.address, settings: Object.freeze({
    organize: p.organize_enabled === true, username: p.username, host: p.host, appendSent: p.append_sent === true,
    smtpHost: typeof p.smtp_host === "string" ? p.smtp_host : undefined,
    draftsFolder: typeof p.drafts_folder === "string" ? p.drafts_folder : undefined,
    sentFolder: typeof p.sent_folder === "string" ? p.sent_folder : undefined,
  }) });
}
