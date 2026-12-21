import { reserve } from "./quotas.js";
import { identityEnabled } from "./identity.js";
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { AdapterError } from "../adapters/errors.js";
import type { Account, DraftInput, DraftSnapshot, WriteCapability } from "../adapters/types.js";
import { digest, envelope, files, snapshotHash, valid, writable } from "../policy/draft.js";
import type { ApprovalDecisionSink } from "../telegram/approval.js";
import { accountQuery, provision } from "./imap.js";
import { toAccount } from "./store.js";

export type Decision = Parameters<ApprovalDecisionSink["onDecision"]>[0];
export type Intent = {
  userId: string; accountId: string; draftId: string; approvalId: string; contentHash: string;
};
type Outcome = "sent" | "failed" | "unknown";
type Client = pg.PoolClient;
type Mail = DraftInput | DraftSnapshot;
const limits = {
  create_draft: [30, 15],
  review_draft: [20, 10],
  send_draft: [10, 5],
} as const;

async function audit(c: Client, a: Pick<Account, "userId" | "accountId">, tool: string, result: string, mail?: Mail) {
  const recipients = mail && [...mail.to, ...mail.cc ?? [], ...mail.bcc ?? []].map((v) => digest(v.email.toLowerCase()));
  const hashes = mail && ("provider" in mail ? mail.attachments.map((f) => f.sha256)
    : mail.attachments?.every((f) => f.kind === "inline") ? files(mail).map((f) => digest(f.content)) : []);
  await c.query(`INSERT INTO audit_log(user_id,account_id,tool,result,recipient_hashes,subject_hash,attachment_hashes)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [a.userId, a.accountId, tool, result, recipients, mail && digest(mail.subject), hashes]);
}

async function charge(c: Client, a: Account, op: keyof typeof limits) {
  // Both scopes use the same window, measured after acquiring the owner lock.
  const window = (await c.query("SELECT date_trunc('minute',clock_timestamp()) AS start")).rows[0].start;
  for (const userWide of [true, false]) {
    const target = userWide ? "(user_id,operation,window_start) WHERE account_id IS NULL"
      : "(user_id,account_id,operation,window_start)";
    const result = await c.query(`INSERT INTO write_rate_limits(user_id,account_id,operation,window_start,used)
      VALUES ($1,$2,$3,$4,1) ON CONFLICT ${target}
      DO UPDATE SET used=write_rate_limits.used+1 WHERE write_rate_limits.used < $5`,
      [a.userId, userWide ? null : a.accountId, op, window, limits[op][userWide ? 0 : 1]]);
    if (result.rowCount !== 1) throw new AdapterError("rate_limited");
  }
}

async function lockOwner(c: Client, id: string, bound = false) {
  const user = (await c.query("SELECT telegram_chat,telegram_user_id FROM users WHERE user_id=$1 AND disabled_at IS NULL FOR UPDATE", [id])).rows[0];
  if (!user || !await identityEnabled(c, id) || (bound && (!user.telegram_user_id || user.telegram_chat !== user.telegram_user_id))) {
    throw new AdapterError("policy_blocked");
  }
}

async function authorize(c: Client, a: Account, capability: Exclude<WriteCapability, "organize">, mail?: Mail) {
  const imap = a.provider === "imap";
  const row = (await c.query(imap
    ? accountQuery(true) + " AND a.account_id=$2 FOR UPDATE OF a,p"
    : "SELECT * FROM accounts WHERE user_id=$1 AND account_id=$2 FOR UPDATE",
    [a.userId, a.accountId])).rows[0];
  if (!row || row.auth_type !== (imap ? "app_password" : "oauth2") || row.address !== a.address || row.provider !== a.provider) {
    throw new AdapterError("not_found");
  }
  const current = toAccount(row, !!provision(a));
  writable(current, capability);
  if (mail) {
    const rules = await c.query<{kind: "allow" | "deny"; pattern: string}>(
      "SELECT kind,pattern FROM recipient_rules WHERE account_id=$1 FOR SHARE", [current.accountId]);
    const patterns = (k: string) => rules.rows.filter((r) => r.kind === k).map((r) => r.pattern);
    envelope(mail, { allow: patterns("allow"), deny: patterns("deny") });
  }
  return current;
}

async function expire(c: Client, userId?: string) {
  await c.query(`WITH expired AS (
    UPDATE send_intents SET status='expired' WHERE status IN ('pending','approved') AND expires_at<=clock_timestamp()
      AND ($1::text IS NULL OR user_id=$1) RETURNING user_id,account_id)
    INSERT INTO audit_log(user_id,account_id,tool,result) SELECT user_id,account_id,'send_draft','expired' FROM expired`, [userId]);
}

const expiry = "floor(extract(epoch FROM expires_at)*1000)::bigint AS deadline";

export class WriteStore {
  constructor(private readonly pool: pg.Pool, private readonly quotaLimit?:number) {}

  private async transaction<T>(work: (c: Client) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      const result = await work(c);
      await c.query("COMMIT");
      return result;
    } catch (e) {
      await c.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      c.release();
    }
  }

  /** Commit quota and audit before credentials, attachment reads or provider I/O. */
  async begin(a: Account, draft?: DraftInput) {
    await this.transaction(async (c) => {
      await lockOwner(c, a.userId, !draft);
      await authorize(c, a, draft ? "draft" : "send", draft);
      if (this.quotaLimit && !await reserve(c,a.userId,draft ? "create_draft" : "send_draft",this.quotaLimit))
        throw new AdapterError("rate_limited");
      await charge(c, a, draft ? "create_draft" : "review_draft");
      await audit(c, a, draft ? "create_draft" : "send_draft", "requested", draft);
    });
  }

  /** Recheck after resolving all sources and refreshing the access token. */
  async prepare(a: Account, draft: DraftInput) {
    return this.transaction(async (c) => {
      await lockOwner(c, a.userId);
      const current = await authorize(c, a, "draft", draft);
      await audit(c, a, "create_draft", "creating", draft);
      return current;
    });
  }

  async enqueue(a: Account, d: DraftSnapshot, key?: string) {
    const hash = snapshotHash(a, d.draftId, d);
    const idempotency = key === undefined ? randomBytes(32).toString("hex") : digest(key);
    return this.transaction(async (c) => {
      await lockOwner(c, a.userId, true);
      await authorize(c, a, "send", d);
      await expire(c, a.userId);
      const prior = (await c.query(`SELECT *,${expiry} FROM send_intents WHERE user_id=$1 AND
        (idempotency_key=$2 OR (account_id=$3 AND draft_id=$4 AND status IN ('pending','approved','sending','unknown','sent')))
        ORDER BY (idempotency_key=$2) DESC LIMIT 1 FOR UPDATE`, [a.userId, idempotency, a.accountId, d.draftId])).rows[0];
      if (prior) {
        if (prior.status === "unknown" || prior.status === "sending") throw new AdapterError("send_unknown");
        valid(prior.account_id === a.accountId && prior.draft_id === d.draftId && prior.content_hash === hash &&
          prior.status === "pending" && (key === undefined || prior.idempotency_key === idempotency));
        return { approvalId: String(prior.approval_id), expiresAt: Number(prior.deadline), created: false };
      }
      await charge(c, a, "send_draft");
      const inserted = await c.query(`INSERT INTO send_intents
          (user_id,account_id,draft_id,content_hash,idempotency_key,approval_id,pending_slot)
        SELECT $1,$2,$3,$4,$5,$6,slot FROM generate_series(1,5) AS slot
        WHERE NOT EXISTS (SELECT FROM send_intents WHERE user_id=$1 AND status IN ('pending','approved') AND pending_slot=slot)
        ORDER BY slot LIMIT 1 RETURNING approval_id,${expiry}`,
        [a.userId, a.accountId, d.draftId, hash, idempotency, randomBytes(32).toString("base64url")]);
      const row = inserted.rows[0];
      if (!row) throw new AdapterError("rate_limited");
      await audit(c, a, "send_draft", "pending", d);
      return { approvalId: String(row.approval_id), expiresAt: Number(row.deadline), created: true };
    });
  }

  /** Lock owner first, then the exact delivery. No provider calls inside transactions. */
  async decide(input: Decision): Promise<Intent | undefined> {
    const { approvalId, telegramUserId, chatId, messageId, decision } = input;
    if (typeof approvalId !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(approvalId) || typeof telegramUserId !== "string" || telegramUserId !== chatId ||
        typeof messageId !== "string" || ![chatId, messageId].every((v) => /^[1-9]\d{0,19}$/.test(v)) ||
        (decision !== "approve" && decision !== "reject")) return;
    return this.transaction(async (c) => {
      const owner = (await c.query(`SELECT user_id FROM users WHERE telegram_user_id=$1 AND telegram_chat=$2 AND disabled_at IS NULL
        FOR UPDATE`, [telegramUserId, chatId])).rows[0];
      if (!owner || !await identityEnabled(c, owner.user_id)) return;
      const userId = String(owner.user_id);
      const params = [userId, approvalId, telegramUserId, chatId, messageId];
      const delivery = await c.query(`SELECT FROM telegram_deliveries WHERE user_id=$1 AND approval_id=$2
        AND telegram_user_id=$3 AND chat_id=$4 AND message_id=$5 AND finalized_at IS NULL FOR UPDATE`, params);
      if (!delivery.rowCount) return;
      await expire(c, userId);
      const status = decision === "approve" ? "approved" : "rejected";
      const changed = await c.query(`UPDATE send_intents SET status=$3 WHERE user_id=$1 AND approval_id=$2
        AND status='pending' AND expires_at>clock_timestamp() RETURNING account_id,draft_id,content_hash`, [userId, approvalId, status]);
      const row = changed.rows[0];
      if (!row) return;
      const intent = { userId, approvalId, accountId: String(row.account_id), draftId: String(row.draft_id), contentHash: String(row.content_hash) };
      await audit(c, intent, "send_draft", status);
      return intent;
    });
  }

  async claim(intent: Intent, a: Account, d: DraftSnapshot, input: Decision) {
    const hash = snapshotHash(a, intent.draftId, d);
    if (hash !== intent.contentHash) throw new AdapterError("draft_changed");
    return this.transaction(async (c) => {
      await lockOwner(c, intent.userId, true);
      const current = await authorize(c, a, "send", d);
      const result = await c.query(`UPDATE send_intents i SET status='sending'
        FROM telegram_deliveries t JOIN users u USING(user_id)
        WHERE i.user_id=$1 AND i.account_id=$2 AND i.approval_id=$3 AND i.draft_id=$4 AND i.content_hash=$5
          AND i.status='approved' AND i.expires_at>clock_timestamp()
          AND t.user_id=i.user_id AND t.approval_id=i.approval_id AND t.finalized_at IS NULL
          AND t.telegram_user_id=$6 AND t.chat_id=$7 AND t.message_id=$8
          AND u.telegram_user_id=t.telegram_user_id AND u.telegram_chat=t.chat_id`,
        [a.userId, a.accountId, intent.approvalId, intent.draftId, hash, input.telegramUserId, input.chatId, input.messageId]);
      if (result.rowCount !== 1) throw new AdapterError("invalid_draft");
      await audit(c, a, "send_draft", "sending", d);
      return current;
    });
  }

  async finish(userId: string, approvalId: string, expected: "pending" | "approved" | "sending", outcome: Outcome, messageId?: string) {
    return this.transaction(async (c) => {
      // Record the result even if the owner was disabled during provider I/O.
      await c.query("SELECT FROM users WHERE user_id=$1 FOR UPDATE", [userId]);
      const result = await c.query(`UPDATE send_intents SET status=$4,provider_message_id=$5
        WHERE user_id=$1 AND approval_id=$2 AND status=$3 RETURNING account_id`, [userId, approvalId, expected, outcome, messageId]);
      if (!result.rows[0]) return false;
      await audit(c, { userId, accountId: result.rows[0].account_id }, "send_draft", outcome);
      return true;
    });
  }

  /** Only UI finalization is retryable. Never reclaim a provider submission. */
  async recover() {
    return this.transaction(async (c) => {
      await expire(c);
      await c.query(`WITH abandoned AS (
        UPDATE send_intents SET status='unknown' WHERE status='sending' AND updated_at < clock_timestamp()-interval '5 minutes'
        RETURNING user_id,account_id)
        INSERT INTO audit_log(user_id,account_id,tool,result) SELECT user_id,account_id,'send_draft','unknown' FROM abandoned`);
      await c.query("DELETE FROM telegram_binding_codes WHERE expires_at <= clock_timestamp()");
      await c.query("DELETE FROM write_rate_limits WHERE window_start < clock_timestamp()-interval '1 day'");
      return (await c.query<{approval_id: string; outcome: "sent" | "rejected" | "expired" | "failed"}>(
        `SELECT approval_id,CASE WHEN status='unknown' THEN 'failed' ELSE status END AS outcome
         FROM send_intents JOIN telegram_deliveries USING(user_id,approval_id)
         WHERE finalized_at IS NULL AND next_attempt_at <= clock_timestamp()
           AND status IN ('sent','rejected','expired','failed','unknown')
         ORDER BY next_attempt_at, updated_at LIMIT 100`)).rows;
    });
  }
}
