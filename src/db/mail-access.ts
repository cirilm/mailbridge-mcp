import { createHash } from "node:crypto";
import type pg from "pg";
import type { Grant } from "../auth.js";
import type { Change, ChangeResult } from "../adapters/organization.js";
import { AdapterError } from "../adapters/errors.js";
import { identityEnabled } from "./identity.js";
import { accountQuery, provision } from "./imap.js";
import { reserve, type Operation } from "./quotas.js";
import { toAccount } from "./store.js";

export type Owner = { userId: string; accountId: string };
export type Access = { enabled: boolean; imap?: boolean; limit?: number };
export type Client = pg.PoolClient;
export const keys = (o: Owner) => [o.userId, o.accountId];

export function requireAccess(ok: unknown): asserts ok {
  if (!ok) throw new AdapterError("policy_blocked");
}

export async function transaction<T>(pool: pg.Pool, work: (c: Client) => Promise<T>) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally { c.release(); }
}

export async function active(c: Client, o: Owner, options: Access, removing = false) {
  requireAccess(options.enabled);
  const u = (await c.query("SELECT telegram_user_id FROM users WHERE user_id=$1 AND disabled_at IS NULL FOR SHARE", [o.userId])).rows[0];
  requireAccess(u && await identityEnabled(c, o.userId));
  const row = (await c.query(accountQuery() + " AND a.account_id=$2 FOR SHARE OF a", keys(o))).rows[0];
  requireAccess(row && row.mailbox_type === "own");
  const account = toAccount(row, options.imap);
  if (!removing) {
    requireAccess(account.status === "ok");
    if (account.provider === "imap") {
      requireAccess(provision(account) && (await c.query(accountQuery(true) +
        " AND a.account_id=$2 AND to_jsonb(p)=$3 FOR SHARE OF p", [...keys(o),row.provision])).rowCount);
    } else requireAccess(row.auth_type === "oauth2");
  }
  return { account, telegram: u.telegram_user_id as string | null };
}

export async function audit(c: Client, o: Owner, tool: string, outcome: string) {
  await c.query("INSERT INTO audit_log(user_id,account_id,tool,result) VALUES($1,$2,$3,$4)", [...keys(o),tool,outcome]);
}

export async function charge(c: Client, o: Owner, tool: Operation, options: Access) {
  const limit = options.limit ?? 30;
  if (!Number.isSafeInteger(limit) || !await reserve(c,o.userId,tool,limit)) throw new AdapterError("rate_limited");
}

export class OrganizationStore {
  constructor(private pool: pg.Pool, private options: Access) {}

  // Commit before dispatch. A crash at any subsequent point leaves the message guarded.
  begin(grant: Grant, accountId: string, change: Change) {
    const o = { userId:grant.userId, accountId };
    return transaction(this.pool, async c => {
      requireAccess(grant.scopes.includes("organize") && change.messageId);
      const { account } = await active(c,o,this.options);
      requireAccess(account.organizeEnabled && account.grantedCapabilities?.includes("organize") &&
        (account.provider !== "imap" || provision(account)?.organize) &&
        (change.tool !== "modify_labels" || account.provider === "gmail"));
      await charge(c,o,change.tool,this.options);
      const fingerprint = createHash("sha256").update(change.messageId).digest("hex");
      const row = (await c.query(`INSERT INTO organization_attempts(user_id,account_id,fingerprint,tool)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING attempt`, [...keys(o),fingerprint,change.tool])).rows[0];
      requireAccess(row);
      await audit(c,o,change.tool,"pending");
      return { account, attempt: row.attempt as string };
    });
  }

  finish(o: Owner, attempt: string, result: ChangeResult) {
    return transaction(this.pool, async c => {
      requireAccess(result.outcome !== "ok" || result.messageId);
      const row = (await c.query(`UPDATE organization_attempts SET outcome=$4 WHERE user_id=$1 AND account_id=$2
        AND attempt=$3 AND outcome='pending' RETURNING tool`, [...keys(o),attempt,result.outcome])).rows[0];
      requireAccess(row);
      await audit(c,o,row.tool,result.outcome);
    });
  }
}
