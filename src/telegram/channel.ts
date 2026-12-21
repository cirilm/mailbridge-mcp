import type pg from "pg";
import type { ApprovalChannel } from "./approval.js";
import { TELEGRAM_ID, TelegramApprovalError, bounded } from "./errors.js";
import { approvalText, finalText, staleText, type FinalOutcome } from "./format.js";
import type { PgPool } from "./pg.js";
import type { TelegramTransport } from "./transport.js";

export const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;

/** Lock and statement timeouts surface as the fixed `timeout`; every other failure is passed on unchanged. */
function failure(error: unknown): unknown {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "55P03" || code === "57014" ? new TelegramApprovalError("timeout") : error;
}

/** Approval IDs travel in `callback_data` (64 bytes at most): `a:<id>` approves, `r:<id>` rejects. */
export const APPROVAL_ID = /^[A-Za-z0-9_-]{1,62}$/;
export const CALLBACK_DATA = /^([ar]):([A-Za-z0-9_-]{1,62})$/;

const OUTCOMES: readonly FinalOutcome[] = ["sent", "rejected", "expired", "failed"];

interface IntentRow {
  status: string;
  draft_id: string;
  live: boolean;
  expires_ms: string;
  telegram_user_id: string | null;
  telegram_chat: string | null;
}

/** A recorded delivery: the exact Telegram message an approval was sent as. */
export interface Delivery {
  chatId: string;
  messageId: string;
}

/** The slice of a pooled connection the claim transaction uses. */
type Db = pg.PoolClient;

/** What the sender needs once it holds the claim. */
interface Claim {
  chatId: string;
  telegramUserId: string;
  expiresAt: number;
}

/**
 * The Telegram side of an approval, shared by the channel and the update handler: send the prompt and record the
 * delivery, and finalize the message exactly once.
 *
 * The message is edited only to close it. A "decision received" edit in between could overwrite a final result
 * that a synchronous or concurrent sender already wrote, so a pressed Approve button simply stays until the final
 * edit removes it; a second press is answered "already approved" and decides nothing.
 */
export class DeliveryUi {
  constructor(
    private readonly pool: PgPool,
    private readonly transport: TelegramTransport,
    private readonly timeoutMs: number,
  ) {}

  /** Best effort; a failed edit never changes what was decided. */
  async edit(delivery: Delivery, text: string): Promise<boolean> {
    try {
      await bounded(this.transport.editMessage({ ...delivery, text }), this.timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  async showFinal(approvalId: string, delivery: Delivery, outcome: FinalOutcome): Promise<void> {
    await this.edit(delivery, finalText(outcome, approvalId));
  }

  /**
   * One prompt per approval, across callers and replicas, with no connection or lock held over the network.
   *
   * 1. A short transaction rechecks the intent and the owner's binding under row locks and inserts the approval's
   *    row in `telegram_prompt_claims` (`ON CONFLICT DO NOTHING RETURNING`). It commits before Telegram is called.
   * 2. Only the caller that inserted the claim sends, once, bounded, outside any transaction.
   * 3. The returned message is then recorded in `telegram_deliveries`.
   *
   * A duplicate request finds the recorded delivery and returns, or, while the claim holder has not recorded one,
   * is refused with `not_pending`. A claim is never released, not even after a timeout: the message may exist, and
   * a second prompt would leave two live sets of buttons. A message that turns up late, after the bounded wait,
   * is neutralized and gets no delivery row, so its buttons can never be honoured.
   */
  async request(req: Parameters<ApprovalChannel["requestApproval"]>[0]): Promise<void> {
    if (
      typeof req.approvalId !== "string" ||
      !APPROVAL_ID.test(req.approvalId) ||
      typeof req.userId !== "string" ||
      req.userId === "" ||
      typeof req.draftId !== "string" ||
      req.draftId === "" ||
      !Array.isArray(req.recipients) ||
      !req.recipients.every((r) => typeof r === "string") ||
      !Array.isArray(req.attachmentNames) ||
      !req.attachmentNames.every((n) => typeof n === "string") ||
      typeof req.subject !== "string" ||
      typeof req.accountLabel !== "string" ||
      typeof req.accountAddress !== "string" ||
      !Number.isSafeInteger(req.bccCount) ||
      req.bccCount < 0
    ) {
      throw new TelegramApprovalError("invalid_request");
    }
    const claim = await this.claim(req);
    if (claim !== undefined) await this.deliver(req, claim);
  }

  /** A pooled connection, waiting at most `ms`. A connection that arrives after that is released again. */
  private async connect(ms: number): Promise<Db> {
    const pending = this.pool.connect();
    try {
      return await bounded(pending, ms);
    } catch (error) {
      pending.then((late) => late.release(), () => undefined);
      throw failure(error);
    }
  }

  /**
   * Step 1. Resolves with what the sender needs when this call took the claim, or undefined when a delivery is
   * already recorded. The transaction is short: lock and statement timeouts bound every statement, and the
   * connection goes back to the pool before Telegram is called.
   */
  private async claim(req: Parameters<ApprovalChannel["requestApproval"]>[0]): Promise<Claim | undefined> {
    const db = await this.connect(this.timeoutMs);
    let open = false;
    let broken = false;
    try {
      await db.query("BEGIN");
      open = true;
      await db.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)", [`${this.timeoutMs}ms`]);
      // Shared row locks keep the intent and the binding from changing until the claim is committed.
      const found = await db.query<IntentRow>(
        `SELECT s.status, s.draft_id, (s.expires_at > clock_timestamp()) AS live,
                (extract(epoch FROM s.expires_at) * 1000)::bigint AS expires_ms,
                u.telegram_user_id, u.telegram_chat
         FROM send_intents s JOIN users u ON u.user_id = s.user_id
         WHERE s.approval_id = $1 AND s.user_id = $2
         FOR SHARE OF s, u`,
        [req.approvalId, req.userId],
      );
      const intent = found.rows[0];
      if (intent === undefined || intent.status !== "pending" || !intent.live || intent.draft_id !== req.draftId) {
        throw new TelegramApprovalError("not_pending");
      }
      const chatId = intent.telegram_chat;
      if (
        intent.telegram_user_id === null ||
        chatId === null ||
        intent.telegram_user_id !== chatId ||
        !TELEGRAM_ID.test(chatId)
      ) {
        throw new TelegramApprovalError("not_bound");
      }

      // Idempotent: a prompt that is already recorded is the answer.
      if (await this.hasDelivery(db, req.approvalId)) return undefined;
      const claimed = await db.query(
        `INSERT INTO telegram_prompt_claims (approval_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (approval_id) DO NOTHING
         RETURNING approval_id`,
        [req.approvalId, req.userId],
      );
      if (claimed.rows.length === 0) {
        // Another caller holds the claim. It may have recorded its delivery since the check above.
        if (await this.hasDelivery(db, req.approvalId)) return undefined;
        throw new TelegramApprovalError("not_pending");
      }
      await db.query("COMMIT");
      open = false;
      return { chatId, telegramUserId: intent.telegram_user_id, expiresAt: Number(intent.expires_ms) };
    } catch (error) {
      throw failure(error);
    } finally {
      if (open) {
        try {
          await db.query("ROLLBACK");
        } catch {
          broken = true;
        }
      }
      // A connection that could not be rolled back is destroyed rather than returned to the pool mid-transaction.
      db.release(broken ? true : undefined);
    }
  }

  /** Steps 2 and 3. Holds no connection while Telegram is called. */
  private async deliver(req: Parameters<ApprovalChannel["requestApproval"]>[0], claim: Claim): Promise<void> {
    const sending = new Promise<{ chatId: string; messageId: string }>((resolve) =>
      resolve(
        this.transport.sendMessage({
          chatId: claim.chatId,
          text: approvalText({
            approvalId: req.approvalId,
            accountLabel: req.accountLabel,
            accountAddress: req.accountAddress,
            recipients: req.recipients,
            bccCount: req.bccCount,
            subject: req.subject,
            attachmentNames: req.attachmentNames,
            expiresAt: claim.expiresAt,
          }),
          buttons: [
            [
              { text: "Approve", callbackData: `a:${req.approvalId}` },
              { text: "Reject", callbackData: `r:${req.approvalId}` },
            ],
          ],
        }),
      ),
    );
    let sent: { chatId: string; messageId: string };
    try {
      sent = await bounded(sending, this.timeoutMs);
    } catch {
      // A send that outlives the bound may still complete. Its message has no delivery row, so take its buttons away.
      sending.then((late) => this.neutralizeLate(late), () => undefined);
      throw new TelegramApprovalError("transport_failed");
    }
    const placed = { chatId: sent.chatId, messageId: sent.messageId };
    if (sent.chatId !== claim.chatId || !TELEGRAM_ID.test(sent.messageId)) {
      await this.edit(placed, staleText());
      throw new TelegramApprovalError("transport_failed");
    }

    try {
      const recorded = await bounded(
        this.pool.query(
          `INSERT INTO telegram_deliveries (approval_id, user_id, telegram_user_id, chat_id, message_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (approval_id) DO NOTHING
           RETURNING approval_id`,
          [req.approvalId, req.userId, claim.telegramUserId, claim.chatId, sent.messageId],
        ),
        this.timeoutMs,
      );
      // Another writer recorded a delivery first: ours is a stray message whose buttons can never be honoured.
      if (recorded.rows.length === 0) await this.edit(placed, staleText());
    } catch {
      // The buttons on a message with no delivery row can never be honoured, so take them away.
      await this.edit(placed, staleText());
      throw new TelegramApprovalError("delivery_not_recorded");
    }
  }

  /** Best effort, bounded, and never throws: closes a message whose send finished after its caller gave up. */
  private async neutralizeLate(late: unknown): Promise<void> {
    const where = late as { chatId?: unknown; messageId?: unknown } | null;
    if (
      typeof where?.chatId !== "string" ||
      typeof where.messageId !== "string" ||
      !TELEGRAM_ID.test(where.chatId) ||
      !TELEGRAM_ID.test(where.messageId)
    ) {
      return;
    }
    await this.edit({ chatId: where.chatId, messageId: where.messageId }, staleText());
  }

  private async hasDelivery(db: Db, approvalId: string): Promise<boolean> {
    const r = await db.query("SELECT 1 FROM telegram_deliveries WHERE approval_id = $1", [approvalId]);
    return r.rows.length > 0;
  }

  /**
   * Records the outcome and closes the message. The first outcome wins: the row is claimed with a conditional
   * update that sets `outcome` and `finalized_at` together, so a repeat or a competing call does nothing. A
   * message that could not be edited keeps its record; its buttons are removed the next time anyone taps them.
   */
  async finalize(approvalId: string, outcome: FinalOutcome): Promise<void> {
    if (!APPROVAL_ID.test(approvalId) || !OUTCOMES.includes(outcome)) throw new TelegramApprovalError("invalid_request");
    const claimed = await this.pool.query<{ chat_id: string; message_id: string }>(
      `UPDATE telegram_deliveries SET outcome = $2, finalized_at = clock_timestamp()
       WHERE approval_id = $1 AND finalized_at IS NULL
       RETURNING chat_id, message_id`,
      [approvalId, outcome],
    );
    const row = claimed.rows[0];
    if (row === undefined) return;
    const delivery = { chatId: row.chat_id, messageId: row.message_id };
    try {
      await bounded(
        this.transport.editMessage({ ...delivery, text: finalText(outcome, approvalId) }),
        this.timeoutMs,
      );
    } catch {
      throw new TelegramApprovalError("transport_failed");
    }
  }
}

/** The `ApprovalChannel` the approval coordinator calls. */
export function createApprovalChannel(ui: DeliveryUi): ApprovalChannel {
  return {
    requestApproval: (req) => ui.request(req),
    finalize: (approvalId, outcome) => ui.finalize(approvalId, outcome),
  };
}
