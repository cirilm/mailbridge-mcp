import { TelegramApprovalError, bounded } from "./errors.js";
import { backoffMs, classifyEditFailure } from "./edit-failure.js";
import { finalText, type FinalOutcome } from "./format.js";
import type { PgPool } from "./pg.js";
import { failure } from "./tx.js";
import type { TelegramTransport } from "./transport.js";

/**
 * Leases the final edit of one delivery. One conditional UPDATE (a pooled query, so no connection outlives it)
 * does all of this atomically:
 *
 * - the delivery is not finalized and its `next_attempt_at` has passed (no other replica holds the lease, and no
 *   backoff is pending);
 * - the send intent is in a terminal state. Statuses never leave a terminal state, so what this statement reads
 *   is the final stored outcome; `unknown` is shown with the `failed` wording;
 * - `attempts` is counted and `next_attempt_at` moves out by the lease, so a concurrent claimer, a tap or the
 *   recovery sweep finds the row not due, and a replica that crashes mid-edit simply lets its lease run out.
 */
export const LEASE_FINAL_EDIT =
  `UPDATE telegram_deliveries d
   SET attempts = d.attempts + 1, next_attempt_at = clock_timestamp() + ($2::bigint * interval '1 millisecond')
   FROM send_intents s
   WHERE d.approval_id = $1 AND d.finalized_at IS NULL AND d.next_attempt_at <= clock_timestamp()
     AND s.user_id = d.user_id AND s.approval_id = d.approval_id
     AND s.status IN ('sent','rejected','expired','failed','unknown')
   RETURNING d.chat_id, d.message_id, d.attempts,
             CASE WHEN s.status = 'unknown' THEN 'failed' ELSE s.status END AS outcome`;

/** Records the outcome after a confirmed edit, or after a permanent edit failure. Both columns change together. */
export const RECORD_FINAL =
  `UPDATE telegram_deliveries SET outcome = $2, finalized_at = clock_timestamp()
   WHERE approval_id = $1 AND finalized_at IS NULL`;

/** Schedules the next attempt, only while the lease this call took is still the latest one. */
export const RESCHEDULE_FINAL_EDIT =
  `UPDATE telegram_deliveries SET next_attempt_at = clock_timestamp() + ($3::bigint * interval '1 millisecond')
   WHERE approval_id = $1 AND finalized_at IS NULL AND attempts = $2`;

interface Leased {
  chat_id: string;
  message_id: string;
  attempts: number | string;
  outcome: FinalOutcome;
}

/**
 * Closes the Telegram message of a terminal approval, exactly from what the database stores. The caller's outcome
 * is only a hint and is not read here.
 *
 * Order: lease, edit, record. The edit happens first and `outcome`/`finalized_at` are written only once Telegram
 * confirmed it (an edit to a message whose text is already final counts) or said the message can never be edited.
 * Every other failure keeps the row open and schedules the next attempt with a bounded backoff, so the edit is
 * retried by the next sweep without anyone tapping again. No pooled connection is held while Telegram is called.
 */
export class Finalizer {
  constructor(
    private readonly pool: PgPool,
    private readonly transport: TelegramTransport,
    private readonly timeoutMs: number,
  ) {}

  /** The lease on a final edit: long enough for the bounded edit and the write after it. */
  get leaseMs(): number {
    return this.timeoutMs * 3 + 5_000;
  }

  async run(approvalId: string): Promise<void> {
    let leased: Leased | undefined;
    try {
      leased = (await this.pool.query<Leased>(LEASE_FINAL_EDIT, [approvalId, this.leaseMs])).rows[0];
    } catch (error) {
      throw failure(error);
    }
    // Not delivered, not terminal yet, finalized already, or another caller holds the lease or a backoff is pending.
    if (leased === undefined) return;
    const attempts = Number(leased.attempts);
    try {
      await bounded(
        this.transport.editMessage({ chatId: leased.chat_id, messageId: leased.message_id, text: finalText(leased.outcome, approvalId) }),
        this.timeoutMs,
      );
    } catch (error) {
      const verdict = classifyEditFailure(error);
      // The message can never be edited, so there is nothing left to retry: close the record.
      if (verdict.kind === "permanent") return this.record(approvalId, leased.outcome);
      await this.pool.query(RESCHEDULE_FINAL_EDIT, [approvalId, attempts, backoffMs(attempts, verdict.retryAfterMs)]).catch(() => undefined);
      throw new TelegramApprovalError("transport_failed");
    }
    await this.record(approvalId, leased.outcome);
  }

  private async record(approvalId: string, outcome: FinalOutcome): Promise<void> {
    try {
      await this.pool.query(RECORD_FINAL, [approvalId, outcome]);
    } catch (error) {
      // The edit is done but unrecorded: the lease runs out and the next attempt repeats the (idempotent) edit.
      throw failure(error);
    }
  }
}
