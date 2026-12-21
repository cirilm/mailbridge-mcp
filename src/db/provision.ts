import { randomUUID } from "node:crypto";
import type pg from "pg";
import { ImapAdapter, type ImapOptions } from "../adapters/imap.js";
import type { Account } from "../adapters/types.js";
import { encryptCredentials } from "../crypto/credentials.js";
import { address, header } from "../policy/draft.js";

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error("IMAP provisioning refused");
}

interface Request {
  user: string;
  address: string;
  host: string;
  username?: string;
  override?: boolean;
  smtp?: string;
  drafts?: string;
  sent?: string;
  append?: boolean;
  organize?: boolean;
  draft?: boolean;
  send?: boolean;
  confirm?: boolean;
}

// Operator-only, create-only. Transport injection is for offline tests.
export async function provisionImap(pool: pg.Pool, key: Buffer, input: Request, password: string,
  transport: Omit<ImapOptions, "provision"> = {}) {
  address({ email: input.address });
  const email = input.address.toLowerCase();
  const username = input.username ?? email;
  header(username);
  valid(username && username === username.trim() && (username.toLowerCase() === email || input.override));
  valid(!input.send || (input.draft && input.confirm && input.smtp));
  valid(!input.confirm || input.send);
  valid(!input.append || input.send);
  for (const folder of [input.drafts, input.sent]) if (folder !== undefined) {
    header(folder);
    valid(folder.length && folder.trim() === folder && Buffer.byteLength(folder) <= 256);
  }
  const account: Account = {
    userId: input.user, accountId: randomUUID(), provider: "imap", address: email, label: email,
    status: "ok", mailboxType: "own", isDefault: false, sendPolicy: input.send ? "confirm" : "draft_only",
    grantedCapabilities: input.send ? ["draft", "send"] : input.draft ? ["draft"] : [],
  };
  if (input.organize === true) account.grantedCapabilities = [...account.grantedCapabilities!, "organize"];
  const settings = { username, host: input.host.toLowerCase(), smtpHost: input.smtp?.toLowerCase() };
  const credentials = { ...settings, imapPassword: password };
  const adapter = new ImapAdapter({ ...transport, provision: () => settings });
  valid(await adapter.health(account, credentials) === "ok");
  const encrypted = encryptCredentials(key, account.accountId, credentials);
  const c = await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    valid((await c.query("SELECT FROM users WHERE user_id=$1 FOR NO KEY UPDATE", [input.user])).rowCount);
    const counts = (await c.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE provider='imap')::int AS imap,
      count(*) FILTER (WHERE lower(address)=$2)::int AS conflicts
      FROM accounts WHERE user_id=$1`, [input.user, email])).rows[0];
    valid(counts.imap < 4 && counts.conflicts === 0);
    await c.query(`INSERT INTO accounts(user_id,account_id,address,label,provider,auth_type,credentials,
      send_policy,granted_capabilities,is_default,organize_enabled)
      VALUES ($1,$2,$3,$3,'imap','app_password',$4,$5,$6,$7,$8)`,
      [input.user, account.accountId, email, encrypted, account.sendPolicy, account.grantedCapabilities, counts.total === 0, input.organize === true]);
    await c.query(`INSERT INTO imap_provisions(user_id,account_id,address,username,username_override,
      host,smtp_host,drafts_folder,sent_folder,append_sent,organize_enabled) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [input.user, account.accountId, email, username, !!input.override, settings.host, settings.smtpHost,
        input.drafts, input.sent, !!input.append, input.organize === true]);
    await c.query("COMMIT");
    return account.accountId;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    c.release();
  }
}
