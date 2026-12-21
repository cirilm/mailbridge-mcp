import { createHash } from "node:crypto";
import type pg from "pg";
import { isDeepStrictEqual } from "node:util";
import type { Account } from "../adapters/types.js";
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

  private async check(c: Client, grant: Grant, accountId: string, tool: Change["tool"] | "list_folders") {
    const read = tool === "list_folders";
    requireAccess(grant.scopes.includes(read ? "read" : "organize"));
    const { account } = await active(c,{ userId: grant.userId, accountId },this.options);
    if (!read) requireAccess(account.organizeEnabled && account.grantedCapabilities?.includes("organize") &&
      (account.provider !== "imap" || provision(account)?.organize) &&
      (tool !== "modify_labels" || account.provider === "gmail") &&
      (tool !== "move_message" || account.provider !== "gmail"));
    return account;
  }

  // Reserve before credential I/O. Only the returned closure can spend this reservation, once.
  async prepare(grant: Grant, accountId: string, tool: Change["tool"] | "list_folders") {
    const o = { userId: grant.userId, accountId };
    const target = await transaction(this.pool, async c => {
      const account = await this.check(c,grant,accountId,tool);
      await charge(c,o,tool,this.options);
      if (tool === "list_folders") await audit(c,o,tool,"authorized");
      return account;
    });
    let used = false;
    const recheck = async (c: Client) => {
      requireAccess(!used);
      used = true;
      const account = await this.check(c,grant,accountId,tool);
      requireAccess(account.userId === target.userId && account.accountId === target.accountId &&
        account.address === target.address && account.provider === target.provider &&
        isDeepStrictEqual(provision(account), provision(target)));
      return account;
    };
    return {
      target,
      folders: () => transaction(this.pool, async c => {
        requireAccess(tool === "list_folders");
        return recheck(c);
      }),
      begin: (change: Change) => transaction(this.pool, async c => {
        requireAccess(change.tool === tool && change.messageId);
        const account = await recheck(c);
        return this.guard(c,o,change,account);
      }),
    };
  }

  async begin(grant: Grant, accountId: string, change: Change) {
    return (await this.prepare(grant, accountId, change.tool)).begin(change);
  }

  private async guard(c: Client, o: Owner, change: Change, account: Account) {
    const fingerprint = createHash("sha256").update(change.messageId).digest("hex");
    const row = (await c.query(`INSERT INTO organization_attempts(user_id,account_id,fingerprint,tool)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING attempt`, [...keys(o),fingerprint,change.tool])).rows[0];
    requireAccess(row);
    await audit(c,o,change.tool,"pending");
    return { account, attempt: row.attempt as string };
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
