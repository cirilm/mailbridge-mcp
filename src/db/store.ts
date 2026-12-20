import { createHash } from "node:crypto";
import pg from "pg";
import type { Account } from "../adapters/types.js";

/** All queries are scoped by user_id. Never add a lookup by account_id alone. */
export class Store {
  constructor(private readonly pool: pg.Pool) {}

  static connect(url: string): Store {
    return new Store(new pg.Pool({ connectionString: url, max: 10 }));
  }

  async userForToken(bearer: string): Promise<string | null> {
    const hash = createHash("sha256").update(bearer).digest("hex");
    const r = await this.pool.query<{ user_id: string }>(
      "SELECT user_id FROM mcp_tokens WHERE token_hash = $1 AND revoked_at IS NULL",
      [hash],
    );
    return r.rows[0]?.user_id ?? null;
  }

  async listAccounts(userId: string): Promise<Account[]> {
    const r = await this.pool.query("SELECT * FROM accounts WHERE user_id = $1 ORDER BY is_default DESC, label", [userId]);
    return r.rows.map(toAccount);
  }

  async getAccount(userId: string, accountId: string): Promise<Account | null> {
    const r = await this.pool.query("SELECT * FROM accounts WHERE user_id = $1 AND account_id = $2", [userId, accountId]);
    return r.rows[0] ? toAccount(r.rows[0]) : null;
  }

  async getEncryptedCredentials(userId: string, accountId: string): Promise<string | null> {
    const r = await this.pool.query<{ credentials: string }>(
      "SELECT credentials FROM accounts WHERE user_id = $1 AND account_id = $2",
      [userId, accountId],
    );
    return r.rows[0]?.credentials ?? null;
  }

  async audit(entry: {
    userId: string;
    accountId?: string;
    tool: string;
    result: string;
    recipients?: string[];
    subjectHash?: string;
    attachmentHashes?: string[];
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_log(user_id, account_id, tool, result, recipients, subject_hash, attachment_hashes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [entry.userId, entry.accountId ?? null, entry.tool, entry.result, entry.recipients ?? null, entry.subjectHash ?? null, entry.attachmentHashes ?? null],
    );
  }
}

function toAccount(row: Record<string, unknown>): Account {
  return {
    accountId: String(row.account_id),
    userId: String(row.user_id),
    provider: row.provider as Account["provider"],
    address: String(row.address),
    label: String(row.label),
    mailboxType: row.mailbox_type as Account["mailboxType"],
    sendPolicy: row.send_policy as Account["sendPolicy"],
    isDefault: Boolean(row.is_default),
    status: row.status as Account["status"],
  };
}
