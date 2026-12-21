import { reserve, type Operation } from "./quotas.js";
import { IdentityStore, identityEnabled } from "./identity.js";
import { accountQuery, attachProvision } from "./imap.js";
import { createHash } from "node:crypto";
import type pg from "pg";
import { WriteStore } from "./writes.js";
import type { Account, WriteCapability } from "../adapters/types.js";

/** An account row found (and locked) while connecting a mailbox. */
export interface ExistingAccount extends Pick<Account, "grantedCapabilities" | "organizeEnabled" | "consentRevision"> {
  accountId: string;
  provider: string;
  mailboxType: string;
  /** Encrypted credential envelope. */
  credentials: string;
}

/** What `connectOAuthAccount` should write, decided inside its transaction. */
export type ConnectPlan =
  | { kind: "reject" }
  | {
      kind: "write";
      accountId: string;
      grantedCapabilities?: readonly WriteCapability[];
      /** Encrypted envelope, sealed for `accountId`. */
      credentials: string;
    };

export type ConnectOutcome = { kind: "rejected" } | { kind: "connected"; accountId: string; created: boolean };

/** All queries are scoped by user_id. Never add a lookup by account_id alone. */
export class Store {
  readonly identities: IdentityStore;
  readonly writes: WriteStore;
  constructor(private readonly pool: pg.Pool, private readonly imapEnabled = false, readonly quotaLimit?: number) {
    this.identities = new IdentityStore(pool);
    this.writes = new WriteStore(pool,quotaLimit);
  }

  reserve(owner:string, tool:Operation, limit:number, units = 1) {
    return reserve(this.pool,owner,tool,limit,units);
  }

  async pruneQuotas() {
    await this.pool.query("DELETE FROM tool_quotas WHERE window_start < clock_timestamp()-interval '1 day'");
  }

  async grantForToken(bearer: string) {
    const hash = createHash("sha256").update(bearer).digest("hex");
    const r = await this.pool.query<{ user_id: string; scopes: string[] }>(
      `SELECT user_id, scopes FROM mcp_tokens JOIN users u USING(user_id) LEFT JOIN identities i USING(user_id)
       WHERE token_hash = $1 AND revoked_at IS NULL AND u.disabled_at IS NULL AND i.disabled_at IS NULL`,
      [hash],
    );
    const row = r.rows[0];
    return row ? { userId: row.user_id, scopes: row.scopes } : null;
  }

  async listAccounts(userId: string): Promise<Account[]> {
    const r = await this.pool.query(this.imapEnabled
      ? accountQuery() + " ORDER BY a.is_default DESC, a.label"
      : "SELECT * FROM accounts WHERE user_id = $1 ORDER BY is_default DESC, label", [userId]);
    return r.rows.map(row => toAccount(row, this.imapEnabled));
  }

  async getAccount(userId: string, accountId: string): Promise<Account | null> {
    const r = await this.pool.query(this.imapEnabled
      ? accountQuery() + " AND a.account_id=$2"
      : "SELECT * FROM accounts WHERE user_id = $1 AND account_id = $2", [userId, accountId]);
    return r.rows[0] ? toAccount(r.rows[0], this.imapEnabled) : null;
  }

  async getEncryptedCredentials(userId: string, accountId: string): Promise<string | null> {
    const r = await this.pool.query<{ credentials: string }>(
      "SELECT credentials FROM accounts WHERE user_id = $1 AND account_id = $2",
      [userId, accountId],
    );
    return r.rows[0]?.credentials ?? null;
  }

  /**
   * Connects an own mailbox of `provider` in one transaction scoped to `userId`.
   *
   * The user row is locked first (`FOR NO KEY UPDATE`: concurrent onboarding for the same user queues
   * up, while rows that merely reference the user stay writable), then the existing account row for
   * the address, if any. `plan` runs inside the transaction with that locked row and decides what to
   * write; it must return the existing account's id when there is one. A reconnect keeps the account
   * id, label, send policy, default flag and recipient rules. It replaces credentials and grants and
   * sets the status to `ok`. A new account is `draft_only` and becomes the default when the user has
   * no account yet.
   */
  async connectOAuthAccount(input: {
    userId: string;
    provider: "gmail" | "m365";
    /** Lower-case mailbox address. */
    address: string;
    plan(existing: ExistingAccount | null): ConnectPlan;
  }): Promise<ConnectOutcome> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const user = await client.query("SELECT user_id FROM users WHERE user_id = $1 AND disabled_at IS NULL FOR UPDATE", [input.userId]);
      if (user.rows.length === 0 || !await identityEnabled(client, input.userId)) {
        await client.query("ROLLBACK");
        return { kind: "rejected" };
      }
      const found = await client.query<{ account_id: string; provider: string; mailbox_type: string; credentials: string; granted_capabilities: WriteCapability[]; organize_enabled: boolean; consent_revision: string }>(
        "SELECT account_id, provider, mailbox_type, credentials, granted_capabilities, organize_enabled, consent_revision FROM accounts WHERE user_id = $1 AND lower(address) = $2 FOR UPDATE",
        [input.userId, input.address],
      );
      if (found.rows.length > 1 || found.rows[0]?.provider === "imap") {
        await client.query("ROLLBACK");
        return { kind: "rejected" };
      }
      const row = found.rows[0];
      const existing: ExistingAccount | null = row
        ? {
            accountId: row.account_id,
            provider: row.provider,
            mailboxType: row.mailbox_type,
            credentials: row.credentials,
            grantedCapabilities: row.granted_capabilities,
            organizeEnabled: row.organize_enabled,
            consentRevision: row.consent_revision,
          }
        : null;

      const plan = input.plan(existing);
      if (plan.kind === "reject" || (existing !== null && plan.accountId !== existing.accountId)) {
        await client.query("ROLLBACK");
        return { kind: "rejected" };
      }

      let created = false;
      if (existing !== null) {
        await client.query(
          "UPDATE accounts SET credentials = $3, auth_type = 'oauth2', status = 'ok', granted_capabilities = $4 WHERE user_id = $1 AND account_id = $2",
          [input.userId, existing.accountId, plan.credentials, plan.grantedCapabilities ?? []],
        );
      } else {
        const count = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM accounts WHERE user_id = $1", [input.userId]);
        await client.query(
          `INSERT INTO accounts(account_id, user_id, provider, address, label, mailbox_type, auth_type, credentials, send_policy, is_default, status, granted_capabilities)
           VALUES ($1, $2, $3, $4, $5, 'own', 'oauth2', $6, 'draft_only', $7, 'ok', $8)`,
          [plan.accountId, input.userId, input.provider, input.address, input.address, plan.credentials, (count.rows[0]?.n ?? 1) === 0, plan.grantedCapabilities ?? []],
        );
        created = true;
      }
      await client.query("COMMIT");
      return { kind: "connected", accountId: plan.accountId, created };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Compare-and-swap of the encrypted credentials: writes `next` only while the row still holds
   * `expected`. False means someone else (a reconnect or another refresh) changed it first.
   */
  async replaceCredentials(userId: string, accountId: string, expected: string, next: string, verified: readonly WriteCapability[] = []): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE accounts SET credentials = $4, granted_capabilities =
         ARRAY(SELECT unnest(granted_capabilities) INTERSECT SELECT unnest($5::text[]))
       WHERE user_id = $1 AND account_id = $2 AND credentials = $3`,
      [userId, accountId, expected, next, verified],
    );
    return (r.rowCount ?? 0) === 1;
  }

  /** Sets `reauth_required` only while the row still holds the credentials that were rejected, so a stale failure never overwrites a reconnect. */
  async markReauthRequired(userId: string, accountId: string, expected: string): Promise<boolean> {
    const r = await this.pool.query(
      "UPDATE accounts SET status = 'reauth_required' WHERE user_id = $1 AND account_id = $2 AND credentials = $3",
      [userId, accountId, expected],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async audit(entry: {
    userId: string;
    accountId?: string;
    tool: string;
    result: string;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO audit_log(user_id, account_id, tool, result)
       VALUES ($1, $2, $3, $4)`,
      [entry.userId, entry.accountId ?? null, entry.tool, entry.result],
    );
  }
}

export function toAccount(row: Record<string, unknown>, enabled = false): Account {
  const account: Account = {
    organizeEnabled: row.organize_enabled === true,
    consentRevision: typeof row.consent_revision === "string" ? row.consent_revision : undefined,
    grantedCapabilities: Array.isArray(row.granted_capabilities)
      ? row.granted_capabilities.filter((v): v is WriteCapability => v === "draft" || v === "send" || v === "organize")
      : [],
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
  if (enabled && row.auth_type === "app_password") attachProvision(account, row.provision as Record<string, unknown>);
  return account;
}
