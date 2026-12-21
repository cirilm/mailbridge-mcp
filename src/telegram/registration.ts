import type { PgPool } from "./pg.js";
import { SET_TIMEOUTS, connect, type Db } from "./tx.js";

/** The message Telegram returned for a prompt, and who it was sent to. */
export interface Placement {
  approvalId: string;
  userId: string;
  telegramUserId: string;
  chatId: string;
  messageId: string;
}

/**
 * What registering a sent prompt came to. Only `abandoned`, `stray` and `not_recorded` allow the message to be
 * neutralized; `unresolved` never does, because a delivery may exist for it.
 *
 * - `recorded`: the delivery for exactly this message exists. `live` says whether the intent was still a live
 *   pending one when it was checked. A recorded delivery of an intent that is no longer live stays recorded, so
 *   the message can still be closed by the final edit.
 * - `stray`: another delivery is recorded for the approval, so this message is not the one anybody can answer.
 * - `abandoned`: the claim was marked abandoned (now or earlier), or is gone with its intent. No delivery for this
 *   message exists, and none can be recorded any more.
 * - `not_recorded`: the transaction failed before COMMIT was sent, so nothing was recorded and nothing can be later.
 * - `unresolved`: COMMIT failed with an unknown result and the recheck could not settle it either.
 */
export type Registration =
  | { kind: "recorded"; live: boolean }
  | { kind: "stray" }
  | { kind: "abandoned" }
  | { kind: "not_recorded" }
  | { kind: "unresolved" };

/**
 * Takes the claim row's lock. `abandoned_at IS NULL` is part of the qualification, so a claim that was abandoned
 * (even while this statement waited for the lock: the row is rechecked once the lock is granted) yields no row.
 * Only the claim row is locked; the intent is read for its state.
 */
export const LOCK_OPEN_CLAIM =
  `SELECT (s.status = 'pending' AND s.expires_at > clock_timestamp()) AS live
   FROM telegram_prompt_claims c
   JOIN send_intents s ON s.user_id = c.user_id AND s.approval_id = c.approval_id
   WHERE c.approval_id = $1 AND c.user_id = $2 AND c.abandoned_at IS NULL
   FOR UPDATE OF c`;

/**
 * Records the delivery. The foreign keys to `send_intents` and to the owner's binding keep it matching both, even
 * if the intent is no longer live.
 */
export const INSERT_DELIVERY =
  `INSERT INTO telegram_deliveries (approval_id, user_id, telegram_user_id, chat_id, message_id)
   VALUES ($1, $2, $3, $4, $5)
   ON CONFLICT (approval_id) DO NOTHING
   RETURNING approval_id`;

export const READ_DELIVERY = "SELECT chat_id, message_id FROM telegram_deliveries WHERE approval_id = $1";

/** Recheck, statement 1: the lock, with no qualification on `abandoned_at`, so the state is read as it stands. */
export const LOCK_CLAIM_FOR_RECHECK =
  `SELECT (c.abandoned_at IS NOT NULL) AS abandoned
   FROM telegram_prompt_claims c
   WHERE c.approval_id = $1 AND c.user_id = $2
   FOR UPDATE`;

/**
 * Recheck, statement 2. It is a separate statement on purpose: a statement's snapshot is taken when it starts, so
 * a delivery committed while statement 1 waited for the lock is visible only to a statement that starts after it.
 */
export const RECHECK_DELIVERY =
  `SELECT d.chat_id, d.message_id, (s.status = 'pending' AND s.expires_at > clock_timestamp()) AS live
   FROM telegram_deliveries d
   JOIN send_intents s ON s.user_id = d.user_id AND s.approval_id = d.approval_id
   WHERE d.approval_id = $1`;

export const ABANDON_CLAIM =
  "UPDATE telegram_prompt_claims SET abandoned_at = clock_timestamp() WHERE approval_id = $1 AND abandoned_at IS NULL";

type Attempt = Registration | { kind: "ambiguous" };

/** Leaves a transaction that is not committed. A connection that cannot be rolled back is destroyed. */
async function leave(db: Db, open: boolean, broken: boolean): Promise<void> {
  let destroy = broken;
  if (open) {
    try {
      await db.query("ROLLBACK");
    } catch {
      destroy = true;
    }
  }
  db.release(destroy ? true : undefined);
}

/**
 * First try, one short transaction with server-side lock and statement timeouts and no client-side race, so the
 * outcome is the transaction's own: it commits, or it fails. A failure before COMMIT is definite (an uncommitted
 * transaction is rolled back when its connection goes). A failure of COMMIT itself is ambiguous: the commit may
 * have been applied and only its reply lost.
 */
async function attempt(pool: PgPool, ms: number, p: Placement): Promise<Attempt> {
  let db: Db;
  try {
    db = await connect(pool, ms);
  } catch {
    return { kind: "not_recorded" };
  }
  let open = false;
  let broken = false;
  try {
    await db.query("BEGIN");
    open = true;
    await db.query(SET_TIMEOUTS, [`${ms}ms`]);
    const locked = await db.query<{ live: boolean }>(LOCK_OPEN_CLAIM, [p.approvalId, p.userId]);
    const claim = locked.rows[0];
    if (claim === undefined) return { kind: "abandoned" };
    const inserted = await db.query(INSERT_DELIVERY, [p.approvalId, p.userId, p.telegramUserId, p.chatId, p.messageId]);
    let result: Registration = { kind: "recorded", live: claim.live };
    if (inserted.rows.length === 0) {
      // Already recorded: by this very message (a repeat) or by another one.
      const existing = (await db.query<{ chat_id: string; message_id: string }>(READ_DELIVERY, [p.approvalId])).rows[0];
      if (existing?.chat_id !== p.chatId || existing.message_id !== p.messageId) result = { kind: "stray" };
    }
    try {
      await db.query("COMMIT");
      open = false;
    } catch {
      open = false;
      broken = true;
      return { kind: "ambiguous" };
    }
    return result;
  } catch {
    return { kind: "not_recorded" };
  } finally {
    await leave(db, open, broken);
  }
}

/**
 * Settles an ambiguous COMMIT. The failed connection is already gone, so this runs on a fresh one and takes the
 * same claim row lock first: that waits for the original transaction to finish, whichever way it ends. The
 * delivery is then read by a new statement, so it sees exactly what was committed.
 *
 * - the exact delivery exists: it was recorded;
 * - no delivery: the claim is marked abandoned in the same transaction, so nothing can record one later, and only
 *   then may the caller take the buttons away;
 * - anything else (lock timeout, connection trouble, a second ambiguous COMMIT): unresolved, and the message is
 *   left alone, because a delivery may exist.
 */
async function recheck(pool: PgPool, ms: number, p: Placement): Promise<Registration> {
  let db: Db;
  try {
    db = await connect(pool, ms);
  } catch {
    return { kind: "unresolved" };
  }
  let open = false;
  let broken = false;
  try {
    await db.query("BEGIN");
    open = true;
    await db.query(SET_TIMEOUTS, [`${ms}ms`]);
    const claim = (await db.query<{ abandoned: boolean }>(LOCK_CLAIM_FOR_RECHECK, [p.approvalId, p.userId])).rows[0];
    // The claim goes with its intent, and so does a delivery.
    if (claim === undefined) return { kind: "abandoned" };
    const delivery = (await db.query<{ chat_id: string; message_id: string; live: boolean }>(RECHECK_DELIVERY, [p.approvalId])).rows[0];
    if (delivery !== undefined) {
      return delivery.chat_id === p.chatId && delivery.message_id === p.messageId ? { kind: "recorded", live: delivery.live } : { kind: "stray" };
    }
    if (claim.abandoned) return { kind: "abandoned" };
    await db.query(ABANDON_CLAIM, [p.approvalId]);
    try {
      await db.query("COMMIT");
      open = false;
    } catch {
      open = false;
      broken = true;
      return { kind: "unresolved" };
    }
    return { kind: "abandoned" };
  } catch {
    return { kind: "unresolved" };
  } finally {
    await leave(db, open, broken);
  }
}

/**
 * Records the delivery of a sent prompt, with no connection or lock held over Telegram. See `Registration` for the
 * possible results. Never throws.
 */
export async function registerDelivery(pool: PgPool, ms: number, placement: Placement): Promise<Registration> {
  const first = await attempt(pool, ms, placement);
  return first.kind === "ambiguous" ? recheck(pool, ms, placement) : first;
}
