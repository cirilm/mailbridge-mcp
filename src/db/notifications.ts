import { AdapterError } from "../adapters/errors.js";
import { createHash, timingSafeEqual } from "node:crypto";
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
const lifecycleEvents = ["reauthorizationRequired","subscriptionRemoved","missed"] as const;
export type Lifecycle = typeof lifecycleEvents[number];
export interface SyncJob extends Owner {
  lifecycle: Lifecycle[];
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
// Equal jitter, 15–30 seconds initially and at most one hour.
const retry = "clock_timestamp() + least(3600,30 * power(2,failures)) * (0.5 + random()/2) * interval '1 second'";
const cleanupSafe = `a.auth_type='oauth2' AND a.provider=t.provider
  AND t.address_hash=encode(sha256(convert_to(a.address,'UTF8')),'hex')
  AND ((t.provider='m365' AND $1 AND NOT EXISTS
    (SELECT FROM notification_push p WHERE p.subscription_id=t.subscription_id))
    OR (t.provider='gmail' AND $2 AND NOT EXISTS
    (SELECT FROM notification_jobs j JOIN accounts b USING(user_id,account_id)
      WHERE b.provider='gmail' AND lower(b.address)=lower(a.address))))`;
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

  async configure(grant: Grant, accountId: string, optIn: boolean, telegram = false) {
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

  async list(grant: Grant, accountId: string, after = "0", limit = 50) {
    const o = owner(grant,accountId);
    return transaction(this.pool, async c => {
      requireAccess(typeof after === "string" && /^\d{1,19}$/.test(after) && BigInt(after) <= 9223372036854775807n && Number.isInteger(limit) && limit >= 1 && limit <= 100);
      await active(c,o,this.options);
      await charge(c,o,"list_notifications",this.options);
      const rows = await c.query<{ event_id:string; message_id:string }>(`SELECT event_id,message_id FROM notification_events
        WHERE user_id=$1 AND account_id=$2 AND event_id>$3 AND expires_at>now() ORDER BY event_id LIMIT $4`,
        [...keys(o),after,limit]);
      await audit(c,o,"list_notifications","ok");
      return rows.rows;
    });
  }

  // Candidates are snapshots. Lock owner first, then compete for each still-due row.
  private async tryClaim<T>(work: (c: Client) => Promise<T | undefined>) {
    try { return await transaction(this.pool,work); }
    catch (e) {
      if (e instanceof AdapterError && e.code === "policy_blocked") return;
      throw e;
    }
  }

  /** The configured upper bound of one claim. A caller may ask for fewer, never for more. */
  get capacity() { return this.options.batch; }

  private take(limit: number | undefined) {
    const n = limit === undefined ? this.options.batch : limit;
    requireAccess(Number.isInteger(n) && n >= 1 && n <= this.options.batch);
    return n;
  }

  /** `limit` (1 to the configured batch, default the batch) lets a worker claim only the slots it has free. */
  async claim(limit?: number): Promise<SyncJob[]> {
    requireAccess(this.options.enabled);
    const take = this.take(limit);
    const due = "due<=now() AND (lease_until IS NULL OR lease_until<=now())";
    const rows = await this.pool.query(`SELECT j.user_id,j.account_id FROM notification_jobs j ${joins}
      WHERE ${enabled} AND (a.provider IN ('gmail','m365') AND a.auth_type='oauth2' OR
        ($1 AND a.provider='imap' AND a.auth_type='app_password' AND EXISTS
          (SELECT FROM imap_provisions p WHERE p.user_id=a.user_id AND p.account_id=a.account_id AND p.address=a.address
            AND p.verified_at IS NOT NULL AND (p.username_override OR lower(p.username)=a.address))))
      AND ${due} ORDER BY j.due LIMIT $2`, [!!this.options.imap,take]);
    const jobs: SyncJob[] = [];
    for (const row of rows.rows) {
      const o = { userId:row.user_id, accountId:row.account_id };
      const claimed = await this.tryClaim(async c => {
        const { account } = await active(c,o,this.options);
        if (!(await c.query(`SELECT FROM notification_jobs WHERE user_id=$1 AND account_id=$2
          AND ${due} FOR UPDATE SKIP LOCKED`,keys(o))).rowCount) return;
        const job = (await c.query(`UPDATE notification_jobs SET lease=gen_random_uuid(),
          claimed_lifecycle=ARRAY(SELECT DISTINCT unnest(claimed_lifecycle || lifecycle)),lifecycle='{}',
          lease_until=clock_timestamp()+interval '2 minutes',dirty=false WHERE user_id=$1 AND account_id=$2
          RETURNING lease,cursor_value,claimed_lifecycle`, keys(o))).rows[0];
        const push = (await c.query<Subscription>(`SELECT ${fields} FROM notification_push
          WHERE user_id=$1 AND account_id=$2 AND address_hash=$3`, [...keys(o),hash(account.address)])).rows[0];
        await audit(c,o,"notification_sync","pending");
        return { ...o, account, lease:job.lease, cursor:job.cursor_value, push, lifecycle:job.claimed_lifecycle };
      });
      if (claimed) jobs.push(claimed);
    }
    return jobs;
  }

  recheck(job: SyncJob) {
    return transaction(this.pool, async c => (await this.locked(c,job)).account);
  }

  private async locked(c: Client, job: SyncJob) {
    const current = await active(c,job,this.options);
    requireAccess(current.account.provider === job.account.provider && current.account.address === job.account.address);
    const row = (await c.query(`SELECT telegram_user_id FROM notification_jobs
      WHERE user_id=$1 AND account_id=$2 AND lease=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
      [...keys(job),job.lease])).rows[0];
    requireAccess(row);
    return { account:current.account, telegram:current.telegram === row.telegram_user_id ? current.telegram : null };
  }

  // Commit IDs, dedup and cursor atomically. A failed fetch never advances the cursor.
  // `retain` names claimed lifecycle signals that could not be handled. They stay pending for the next claim, together
  // with signals that arrived meanwhile. Without it a successful page acknowledges the whole claimed set. It is ignored
  // when `page` is null, because a failure keeps the entire claimed set anyway.
  async complete(job: SyncJob, page: Page | null, retain?: readonly Lifecycle[]) {
    const keep = [...new Set(retain ?? [])];
    requireAccess(Array.isArray(job.lifecycle) && keep.every(e => lifecycleEvents.includes(e) && job.lifecycle.includes(e)));
    return transaction(this.pool, async c => {
      const { telegram } = await this.locked(c,job);
      let count = 0;
      if (page) {
        requireAccess(page.messageIds.length <= 500 && typeof page.cursor === "string" && page.cursor.length);
        const inserted = await c.query(`INSERT INTO notification_events(user_id,account_id,message_id,expires_at)
          SELECT DISTINCT $1::text,$2::text,id,now()+interval '7 days' FROM unnest($3::text[]) id
          ON CONFLICT(user_id,account_id,message_id) DO UPDATE SET expires_at=excluded.expires_at,
            event_id=excluded.event_id WHERE notification_events.expires_at<=now()`, [...keys(job),page.messageIds]);
        count = inserted.rowCount ?? 0;
      }
      const updated = await c.query(`UPDATE notification_jobs SET cursor_value=coalesce($3,cursor_value),lease=NULL,lease_until=NULL,
        alert_pending=alert_pending OR $6,
        claimed_lifecycle=CASE WHEN $3 IS NULL THEN claimed_lifecycle
          ELSE ARRAY(SELECT DISTINCT e FROM unnest(claimed_lifecycle) e WHERE e=ANY($7::text[]) ORDER BY e) END,
        failures=CASE WHEN $3 IS NULL THEN least(7,failures+1) ELSE 0 END,
        due=CASE WHEN $3 IS NULL THEN ${retry} WHEN dirty OR $4 THEN now() ELSE now()+$5*interval '1 second' END
        WHERE user_id=$1 AND account_id=$2 RETURNING alert_pending`, [...keys(job),page?.cursor,!!page?.more,this.options.pollSeconds,!!count && !!telegram,keep]);
      await audit(c,job,"notification_sync",page ? "ok" : "error");
      return { count, alertPending: updated.rows[0].alert_pending as boolean };
    });
  }

  // Consume before dispatch. Never replay a possibly delivered Telegram alert.
  takeAlert(o: Owner) {
    return transaction(this.pool, async c => {
      const { telegram } = await active(c,o,this.options);
      if (!telegram) return;
      const result = await c.query(`UPDATE notification_jobs SET alert_pending=false,alert_after=clock_timestamp()+interval '1 minute'
        WHERE user_id=$1 AND account_id=$2 AND telegram_user_id=$3 AND alert_pending AND alert_after<=clock_timestamp()`, [...keys(o),telegram]);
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

  async wakeGmail(address: string, hintId: string) {
    requireAccess(this.options.enabled && this.options.google);
    return this.wake("p.provider='gmail' AND lower(a.address)=lower($1)",[address],hintId);
  }

  async wakeGraph(binding: GraphBinding, hintId: string, event?: Lifecycle) {
    requireAccess(this.options.enabled && this.options.microsoft &&
      (event === undefined || lifecycleEvents.includes(event)) && typeof binding.clientState === "string");
    return this.wake(`p.provider='m365' AND p.subscription_id=$1 AND p.tenant::text=$2 AND p.resource=$3`,
      [binding.subscriptionId,binding.tenant,binding.resource],hintId,binding.clientState,event);
  }

  private async wake(match: string, args: string[], hintId: string, state?: string, event?: Lifecycle) {
    requireAccess(typeof hintId === "string" && hintId.length && hintId.length <= 1024);
    const fingerprint = hash(JSON.stringify([event,hintId]));
    return transaction(this.pool,async c => {
      const rows = await c.query(`SELECT p.binding_id,p.state_hash,j.user_id,j.account_id
        FROM notification_jobs j JOIN notification_push p USING(user_id,account_id) ${joins}
        WHERE a.provider=p.provider AND a.auth_type='oauth2' AND p.expires_at>clock_timestamp()
        AND p.address_hash=encode(sha256(convert_to(a.address,'UTF8')),'hex') AND ${enabled} AND ${match}
        ORDER BY j.user_id,j.account_id FOR UPDATE OF j`,args);
      let count = 0;
      for (const row of rows.rows) {
        if (state !== undefined && !timingSafeEqual(Buffer.from(row.state_hash,"hex"),Buffer.from(hash(state),"hex"))) continue;
        // A replacement may have committed while we waited for the job lock.
        const accepted = await c.query(`INSERT INTO notification_hints(binding_id,fingerprint,expires_at)
          SELECT binding_id,$2,clock_timestamp()+interval '10 minutes' FROM notification_push
          WHERE binding_id=$1 AND expires_at>clock_timestamp()
          ON CONFLICT(binding_id,fingerprint) DO UPDATE SET expires_at=excluded.expires_at
          WHERE notification_hints.expires_at<=clock_timestamp()`,[row.binding_id,fingerprint]);
        if (!accepted.rowCount) continue;
        await c.query(`UPDATE notification_jobs SET dirty=true,due=CASE WHEN failures=0 THEN now() ELSE due END,
          lifecycle=CASE WHEN $3::text IS NULL OR $3=ANY(lifecycle) THEN lifecycle ELSE array_append(lifecycle,$3) END
          WHERE user_id=$1 AND account_id=$2`,[row.user_id,row.account_id,event]);
        count++;
      }
      return count;
    });
  }

  watch(job: SyncJob, expiry: Date) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.google && job.account.provider === "gmail" && expiry.getTime()>Date.now());
      await c.query(`INSERT INTO notification_push(user_id,account_id,provider,expires_at,address_hash) VALUES($1,$2,'gmail',$3,$4)
        ON CONFLICT(user_id,account_id) DO UPDATE SET expires_at=excluded.expires_at,address_hash=excluded.address_hash`, [...keys(job),expiry,hash(job.account.address)]);
    });
  }

  prepareGraph(job: SyncJob, tenant: string, resource: string, clientState: string, validation: string) {
    return transaction(this.pool, async c => {
      await this.locked(c,job);
      requireAccess(this.options.microsoft && job.account.provider === "m365" &&
        clientState.length>=32 && validation.length>=32 && validation!==clientState);
      await c.query("DELETE FROM notification_push WHERE user_id=$1 AND account_id=$2",keys(job));
      await c.query(`INSERT INTO notification_push(user_id,account_id,provider,tenant,resource,state_hash,validation_hash,address_hash,expires_at)
        VALUES($1,$2,'m365',$3,$4,$5,$6,$7,now()+interval '5 minutes')`,
        [...keys(job),tenant,resource,hash(clientState),hash(validation),hash(job.account.address)]);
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

  private cleanupFlags() { return [!!this.options.microsoft,!!this.options.google]; }

  async claimCleanup(limit?: number): Promise<CleanupJob[]> {
    requireAccess(this.options.enabled);
    const take = this.take(limit);
    const eligible = `FROM notification_cleanup t ${joins}
      WHERE ${enabled} AND ${cleanupSafe} AND t.due<=now() AND t.expires_at>clock_timestamp()
      AND (t.lease_until IS NULL OR t.lease_until<=now())`;
    const rows = await this.pool.query(`SELECT t.id,t.user_id,t.account_id ${eligible}
      ORDER BY t.due LIMIT $3`,[...this.cleanupFlags(),take]);
    const jobs: CleanupJob[] = [];
    for (const {user_id:userId,account_id:accountId,id} of rows.rows) {
      const o = { userId,accountId };
      const claimed = await this.tryClaim(async c => {
        await active(c,o,this.options);
        if (!(await c.query(`SELECT ${eligible} AND t.id=$3 FOR UPDATE OF t SKIP LOCKED`,
          [...this.cleanupFlags(),id])).rowCount) return;
        const result = await c.query(`UPDATE notification_cleanup SET lease=gen_random_uuid(),
          lease_until=clock_timestamp()+interval '2 minutes' WHERE user_id=$1 AND account_id=$2 AND id=$3
          RETURNING id,lease,${fields}`,[...keys(o),id]);
        await audit(c,o,"notification_cleanup","pending");
        return { ...o,...result.rows[0] } as CleanupJob;
      });
      if (claimed) jobs.push(claimed);
    }
    return jobs;
  }

  recheckCleanup(job: CleanupJob) {
    return transaction(this.pool,async c => {
      const { account } = await active(c,job,this.options);
      requireAccess((await c.query(`SELECT FROM notification_cleanup t ${joins}
        WHERE ${enabled} AND ${cleanupSafe} AND t.user_id=$3 AND t.account_id=$4 AND t.id=$5 AND t.lease=$6
        AND t.provider=$7 AND t.subscription_id IS NOT DISTINCT FROM $8 AND t.tenant IS NOT DISTINCT FROM $9
        AND t.resource IS NOT DISTINCT FROM $10 AND t.lease_until>clock_timestamp() AND t.expires_at>clock_timestamp()
        FOR UPDATE OF t`,[...this.cleanupFlags(),...keys(job),job.id,job.lease,job.provider,job.subscription_id,
          job.tenant,job.resource])).rowCount);
      return account;
    });
  }

  finishCleanup(job: CleanupJob, ok: boolean) {
    return transaction(this.pool, async c => {
      await active(c,job,this.options);
      const sql = ok ? "DELETE FROM notification_cleanup" :
        `UPDATE notification_cleanup SET lease=NULL,lease_until=NULL,failures=least(7,failures+1),due=${retry}`;
      requireAccess((await c.query(sql + " WHERE user_id=$1 AND account_id=$2 AND id=$3 AND lease=$4 AND lease_until>clock_timestamp()",
        [...keys(job),job.id,job.lease])).rowCount);
      await audit(c,job,"notification_cleanup",ok ? "ok" : "error");
    });
  }

  async prune() {
    requireAccess(this.options.enabled);
    await this.pool.query(`DELETE FROM notification_hints WHERE (binding_id,fingerprint) IN
      (SELECT binding_id,fingerprint FROM notification_hints WHERE expires_at<=now() LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    await this.pool.query(`DELETE FROM notification_events WHERE event_id IN
      (SELECT event_id FROM notification_events WHERE expires_at<=now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    await this.pool.query(`DELETE FROM notification_cleanup WHERE id IN
      (SELECT id FROM notification_cleanup WHERE expires_at<=now() LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
  }
}

export type NotificationRepository = Pick<NotificationStore,keyof NotificationStore>;
