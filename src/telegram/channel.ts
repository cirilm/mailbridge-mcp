import type { ApprovalChannel } from "./approval.js";
import { TELEGRAM_ID, TelegramApprovalError, bounded } from "./errors.js";
import { Finalizer } from "./finalization.js";
import { approvalText, finalText, staleText, type FinalOutcome } from "./format.js";
import type { PgPool } from "./pg.js";
import { registerDelivery } from "./registration.js";
import { SET_TIMEOUTS, connect, failure, type Db } from "./tx.js";
import type { TelegramTransport } from "./transport.js";

export const DEFAULT_TRANSPORT_TIMEOUT_MS = 10_000;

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
  private readonly finalizer: Finalizer;

  constructor(
    private readonly pool: PgPool,
    private readonly transport: TelegramTransport,
    private readonly timeoutMs: number,
  ) {
    this.finalizer = new Finalizer(pool, transport, timeoutMs);
  }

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
   * 3. The returned message is recorded in `telegram_deliveries` by `registerDelivery`: a dedicated short
   *    transaction that locks the claim row, requires it not to be abandoned and inserts the delivery, with
   *    server-side lock and statement timeouts and no client-side race. A delivery is recorded for a matching
   *    intent and binding even when the intent is no longer live, so the message can still be closed; the request
   *    then fails with `not_pending`. If COMMIT's result is unknown, the recheck runs in a fresh transaction under
   *    the same claim lock: an exact delivery is success, none marks the claim abandoned before the buttons are
   *    taken away, and an unsettled recheck never touches the message.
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

  /**
   * Step 1. Resolves with what the sender needs when this call took the claim, or undefined when a delivery is
   * already recorded. The transaction is short: lock and statement timeouts bound every statement, and the
   * connection goes back to the pool before Telegram is called.
   */
  private async claim(req: Parameters<ApprovalChannel["requestApproval"]>[0]): Promise<Claim | undefined> {
    const db = await connect(this.pool, this.timeoutMs);
    let open = false;
    let broken = false;
    try {
      await db.query("BEGIN");
      open = true;
      await db.query(SET_TIMEOUTS, [`${this.timeoutMs}ms`]);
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

    const registration = await registerDelivery(this.pool, this.timeoutMs, {
      approvalId: req.approvalId,
      userId: req.userId,
      telegramUserId: claim.telegramUserId,
      chatId: claim.chatId,
      messageId: sent.messageId,
    });
    switch (registration.kind) {
      case "recorded":
        if (registration.live) return;
        // The prompt is recorded but its intent is no longer live and pending. Close the message now if the
        // intent is already terminal; otherwise the final edit follows when the core settles the intent.
        await this.finalizer.run(req.approvalId).catch(() => undefined);
        throw new TelegramApprovalError("not_pending");
      case "stray":
        // Another delivery is the recorded one: this message's buttons can never be honoured.
        await this.edit(placed, staleText());
        return;
      case "abandoned":
      case "not_recorded":
        // No delivery exists for this message and none can be recorded any more.
        await this.edit(placed, staleText());
        throw new TelegramApprovalError("delivery_not_recorded");
      case "unresolved":
        // A delivery may exist for this message: leave it exactly as it is.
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
   * Closes the message of a terminal approval from the outcome the database stores for its send intent. The
   * `outcome` argument is only the caller's hint: it is validated and then ignored, so a stale or wrong hint can
   * never change what the message says. An intent that is not terminal yet, a delivery that is already finalized
   * and one whose edit is leased to another caller or waiting out a backoff are left alone. There is no interim
   * edit.
   *
   * The edit comes first and `outcome` / `finalized_at` are written together only once it is confirmed (or Telegram
   * says the message can never be edited). A failed edit stays pending: it reports `transport_failed` here and is
   * retried by the next `finalize` once its backoff has passed, which the core's recovery sweep calls without
   * anyone tapping again. See `finalization.ts` and docs/telegram.md for the lease and the retry schedule.
   */
  async finalize(approvalId: string, outcome: FinalOutcome): Promise<void> {
    if (!APPROVAL_ID.test(approvalId) || !OUTCOMES.includes(outcome)) throw new TelegramApprovalError("invalid_request");
    await this.finalizer.run(approvalId);
  }
}

/** The `ApprovalChannel` the approval coordinator calls. */
export function createApprovalChannel(ui: DeliveryUi): ApprovalChannel {
  return {
    requestApproval: (req) => ui.request(req),
    finalize: (approvalId, outcome) => ui.finalize(approvalId, outcome),
  };
}
