import { createHash } from "node:crypto";
import type pg from "pg";
import type { Grant } from "../auth.js";
import type { Account } from "../adapters/types.js";
import { active, audit, charge, keys, requireAccess, transaction, type Access, type Client, type Owner } from "./mail-access.js";

export interface NotificationOptions extends Access {
  pollSeconds: number;
  batch: number;
  google?: boolean;
  microsoft?: boolean;
}
export interface Subscription {
  provider: "gmail" | "m365";
  subscription_id: string | null;
  tenant: string | null;
  resource: string | null;
  expires_at: Date;
}
export interface SyncJob extends Owner {
  account: Account;
  lease: string;
  cursor: string | null;
  push?: Subscription;
}
export interface CleanupJob extends Owner, Subscription { id: string; lease: string }
export interface GraphBinding { tenant: string; resource: string; subscriptionId: string; clientState: string }
export interface Page { cursor: string; messageIds: readonly string[]; more?: boolean }
export interface NotificationSource {
  fetch(job: SyncJob, signal: AbortSignal): Promise<Page>;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const enabled = `a.status='ok' AND a.mailbox_type='own' AND u.disabled_at IS NULL AND i.disabled_at IS NULL`;
const joins = `JOIN accounts a USING(user_id,account_id) JOIN users u USING(user_id) LEFT JOIN identities i USING(user_id)`;
const fields = "provider,subscription_id,tenant,resource,expires_at";

function owner(grant: Grant, accountId: string) {
  requireAccess(grant.scopes.includes("read") && grant.scopes.includes("notify"));
  return { userId: grant.userId, accountId };
}

export class NotificationStore {
  constructor(private pool: pg.Pool, private options: NotificationOptions) {
    const { batch, pollSeconds } = options;
    requireAccess(Number.isInteger(batch) && batch >= 1 && batch <= 100 &&
      Number.isInteger(pollSeconds) && pollSeconds >= 30 && pollSeconds <= 86400);
  }

  configure(grant: Grant, accountId: string, optIn: boolean, telegram = false) {
    const o = owner(grant,accountId);
    return transaction(this.pool, async c => {
      const current = await active(c,o,this.options,!optIn);
      const tool = optIn ? "enable_notifications" : "disable_notifications";
      await charge(c,o,tool,this.options);
      if (optIn) {
        requireAccess(!telegram || current.telegram);
        await c.query(`INSERT INTO notification_jobs(user_id,account_id,telegram_user_id) VALUES($1,$2,$3)
          ON CONFLICT(user_id,account_id) DO UPDATE SET telegram_user_id=excluded.telegram_user_id,
          alert_pending=notification_jobs.alert_pending AND excluded.telegram_user_id IS NOT NULL`,
          [...keys(o),telegram ? current.telegram : null]);
      } else {
        await c.query("DELETE FROM notification_jobs WHERE user_id=$1 AND account_id=$2",keys(o));
      }
      await audit(c,o,tool,optIn && telegram ? "telegram_enabled" : "ok");
    });
  }

  list(grant: Grant, accountId: string, after = "0", limit = 50) {
    const o = owner(grant,accountId);
    return transaction(this.pool, async c => {
      requireAccess(/^\d{1,19}$/.test(after) && Number.isInteger(limit) && limit >= 1 && limit <= 100);
      await active(c,o,this.options);
      await charge(c,o,"list_notifications",this.options);
      const rows = await c.query<{ event_id:string; message_id:string }>(`SELECT event_id,message_id FROM notification_events
        WHERE user_id=$1 AND account_id=$2 AND event_id>$3 AND expires_at>now() ORDER BY event_id LIMIT $4`,
        [...keys(o),after,limit]);
      await audit(c,o,"list_notifications","ok");
      return rows.rows;
    });
  }

  async claim(): Promise<SyncJob[]> {
    requireAccess(this.options.enabled);
    return transaction(this.pool, async c => {
      const rows = await c.query(`SELECT j.user_id,j.account_id FROM notification_jobs j ${joins}
        WHERE ${enabled} AND (a.provider IN ('gmail','m365') AND a.auth_type='oauth2' OR
          ($1 AND a.provider='imap' AND a.auth_type='app_password' AND EXISTS
            (SELECT FROM imap_provisions p WHERE p.user_id=a.user_id AND p.account_id=a.account_id AND p.address=a.address)))
        AND j.due<=now() AND (j.lease_until IS NULL OR j.lease_until<=now())
        ORDER BY j.due LIMIT $2 FOR UPDATE OF j SKIP LOCKED`, [!!this.options.imap,this.options.batch]);
      const jobs: SyncJob[] = [];
      for (const row of rows.rows) {
        const o = { userId:row.user_id, accountId:row.account_id };
        const { account } = await active(c,o,this.options);
        const job = (await c.query(`UPDATE notification_jobs SET lease=gen_random_uuid(),
          lease_until=clock_timestamp()+interval '2 minutes',dirty=false WHERE user_id=$1 AND account_id=$2
          RETURNING lease,cursor_value`, keys(o))).rows[0];
        const push = (await c.query<Subscription>(`SELECT ${fields} FROM notification_push
          WHERE user_id=$1 AND account_id=$2`, keys(o))).rows[0];
        await audit(c,o,"notification_sync","pending");
        jobs.push({ ...o, account, lease:job.lease, cursor:job.cursor_value, push });
      }
      return jobs;
    });
  }

  private async locked(c: Client, job: SyncJob) {
    const current = await active(c,job,this.options);
    requireAccess(current.account.provider === job.account.provider && current.account.address === job.account.address);
    const row = (await c.query(`SELECT telegram_user_id FROM notification_jobs
      WHERE user_id=$1 AND account_id=$2 AND lease=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
      [...keys(job),job.lease])).rows[0];
    requireAccess(row);
    return current.telegram && current.telegram === row.telegram_user_id ? current.telegram : null;
  }

  // Commit IDs, dedup and cursor atomically. A failed fetch never advances the cursor.
  complete(job: SyncJob, page: Page | null) {
    return transaction(this.pool, async c => {
      const telegram = await this.locked(c,job);
      let count = 0;
      if (page) {
        requireAccess(page.messageIds.length <= 500 && typeof page.cursor === "string" && page.cursor.length);
        const inserted = await c.query(`INSERT INTO notification_events(user_id,account_id,message_id,expires_at)
          SELECT DISTINCT $1::text,$2::text,id,now()+interval '7 days' FROM unnest($3::text[]) id
          ON CONFLICT(user_id,account_id,message_id) DO UPDATE SET expires_at=excluded.expires_at,
            event_id=excluded.event_id WHERE notification_events.expires_at<=now()`, [...keys(job),page.messageIds]);
        count = inserted.rowCount ?? 0;
      }
      await c.query(`UPDATE notification_jobs SET cursor_value=coalesce($3,cursor_value),lease=NULL,lease_until=NULL,
        alert_pending=alert_pending OR $6,
        due=CASE WHEN dirty OR $4 THEN now() ELSE now()+$5*interval '1 second' END
        WHERE user_id=$1 AND account_id=$2`, [...keys(job),page?.cursor,!!page?.more,this.options.pollSeconds,!!count && !!telegram]);
      await audit(c,job,"notification_sync",page ? "ok" : "error");
      return { count, alertPending: !!count && !!telegram };
    });
  }

  // Consume before dispatch. Never replay a possibly delivered Telegram alert.
  takeAlert(o: Owner) {
    return transaction(this.pool, async c => {
      const { telegram } = await active(c,o,this.options);
      if (!telegram) return;
      const result = await c.query(`UPDATE notification_jobs SET alert_pending=false
        WHERE user_id=$1 AND account_id=$2 AND telegram_user_id=$3 AND alert_pending`, [...keys(o),telegram]);
      if (!result.rowCount) return;
      await audit(c,o,"notification_alert","pending");
      return telegram;
    });
  }

  alertOutcome(o: Owner, result: "ok" | "error" | "unknown") {
    return transaction(this.pool, async c => {
      await active(c,o,this.options);
      await audit(c,o,"notification_alert",result);
    });
  }

  async wakeGmail(address: string) {
    requireAccess(this.options.enabled && this.options.google);
    return this.wake("p.provider='gmail' AND lower(a.address)=lower($1)",[address]);
  }

  async wakeGraph(binding: GraphBinding) {
    requireAccess(this.options.enabled && this.options.microsoft);
    return this.wake(`p.provider='m365' AND p.subscription_id=$1 AND p.tenant=$2 AND p.resource=$3 AND p.state_hash=$4`,
      [binding.subscriptionId,binding.tenant,binding.resource,hash(binding.clientState)]);
  }

  private async wake(match: string, args: string[]) {
    const result = await this.pool.query(`UPDATE notification_jobs j SET dirty=true,due=now()
      FROM notification_push p ${joins} WHERE j.user_id=p.user_id AND j.account_id=p.account_id
      AND a.provider=p.provider AND p.expires_at>now() AND ${enabled} AND ${match}`, args);
    return result.rowCount;
  }

  watch(job: SyncJob, expiry: Date) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.google && job.account.provider === "gmail" && expiry.getTime()>Date.now());
      await c.query(`INSERT INTO notification_push(user_id,account_id,provider,expires_at) VALUES($1,$2,'gmail',$3)
        ON CONFLICT(user_id,account_id) DO UPDATE SET expires_at=excluded.expires_at`, [...keys(job),expiry]);
    });
  }

  prepareGraph(job: SyncJob, tenant: string, resource: string, clientState: string, validation: string) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.microsoft && job.account.provider === "m365" &&
        clientState.length>=32 && validation.length>=32 && validation!==clientState);
      await c.query("DELETE FROM notification_push WHERE user_id=$1 AND account_id=$2",keys(job));
      await c.query(`INSERT INTO notification_push(user_id,account_id,provider,tenant,resource,state_hash,validation_hash,expires_at)
        VALUES($1,$2,'m365',$3,$4,$5,$6,now()+interval '5 minutes')`,
        [...keys(job),tenant,resource,hash(clientState),hash(validation)]);
    });
  }

  async pendingGraph(validation: string) {
    requireAccess(this.options.enabled && this.options.microsoft);
    return (await this.pool.query(`SELECT FROM notification_push p ${joins} WHERE p.validation_hash=$1
      AND p.provider='m365' AND a.provider=p.provider AND p.subscription_id IS NULL AND p.expires_at>now() AND ${enabled}`,
      [hash(validation)])).rowCount === 1;
  }

  bindGraph(job: SyncJob, binding: GraphBinding, expiry: Date) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.microsoft && job.account.provider === "m365" && expiry.getTime()>Date.now());
      const result = await c.query(`UPDATE notification_push SET subscription_id=$3,expires_at=$4,validation_hash=NULL
        WHERE user_id=$1 AND account_id=$2 AND provider='m365' AND tenant=$5 AND resource=$6 AND state_hash=$7
        AND (subscription_id=$3 OR (subscription_id IS NULL AND expires_at>now()))`,
        [...keys(job),binding.subscriptionId,expiry,binding.tenant,binding.resource,hash(binding.clientState)]);
      requireAccess(result.rowCount);
    });
  }

  renewGraph(job: SyncJob, subscription: string, expiry: Date) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.microsoft && job.account.provider === "m365" && expiry.getTime()>Date.now());
      requireAccess((await c.query(`UPDATE notification_push SET expires_at=$4 WHERE user_id=$1 AND account_id=$2
        AND provider='m365' AND subscription_id=$3`, [...keys(job),subscription,expiry])).rowCount);
    });
  }

  async claimCleanup(): Promise<CleanupJob[]> {
    requireAccess(this.options.enabled);
    return transaction(this.pool, async c => {
      const rows = await c.query(`SELECT t.id,t.user_id,t.account_id,t.provider,t.tenant,t.resource,t.expires_at,t.subscription_id
        FROM notification_cleanup t ${joins}
        WHERE ${enabled} AND a.provider=t.provider AND t.due<=now() AND t.expires_at>now()
        AND (t.lease_until IS NULL OR t.lease_until<=now())
        AND ((t.provider='m365' AND $1 AND NOT EXISTS
          (SELECT FROM notification_push p WHERE p.subscription_id=t.subscription_id))
          OR (t.provider='gmail' AND $2 AND NOT EXISTS
          (SELECT FROM notification_jobs j JOIN accounts b USING(user_id,account_id)
            WHERE b.provider='gmail' AND lower(b.address)=lower(a.address))))
        ORDER BY t.due LIMIT $3 FOR UPDATE OF t SKIP LOCKED`,
        [!!this.options.microsoft,!!this.options.google,this.options.batch]);
      const jobs: CleanupJob[] = [];
      for (const {user_id:userId,account_id:accountId,...row} of rows.rows) {
        const o = { userId,accountId };
        await active(c,o,this.options);
        const result = await c.query(`UPDATE notification_cleanup SET lease=gen_random_uuid(),
          lease_until=now()+interval '2 minutes' WHERE user_id=$1 AND account_id=$2 AND id=$3 RETURNING lease`,
          [...keys(o),row.id]);
        await audit(c,o,"notification_cleanup","pending");
        jobs.push({ ...o,...row,lease:result.rows[0].lease } as CleanupJob);
      }
      return jobs;
    });
  }

  finishCleanup(job: CleanupJob, ok: boolean) {
    return transaction(this.pool, async c => {
      await active(c,job,this.options);
      const sql = ok ? "DELETE FROM notification_cleanup" :
        "UPDATE notification_cleanup SET lease=NULL,lease_until=NULL,due=now()+interval '5 minutes'";
      requireAccess((await c.query(sql + " WHERE user_id=$1 AND account_id=$2 AND id=$3 AND lease=$4 AND lease_until>now()",
        [...keys(job),job.id,job.lease])).rowCount);
      await audit(c,job,"notification_cleanup",ok ? "ok" : "error");
    });
  }

  async prune() {
    requireAccess(this.options.enabled);
    await this.pool.query(`DELETE FROM notification_events WHERE event_id IN
      (SELECT event_id FROM notification_events WHERE expires_at<=now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    await this.pool.query(`DELETE FROM notification_cleanup WHERE id IN
      (SELECT id FROM notification_cleanup WHERE expires_at<=now() LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
  }
}

export type NotificationRepository = Pick<NotificationStore,keyof NotificationStore>;
