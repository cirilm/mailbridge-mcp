import type { ApprovalChannel } from "./approval.js";
import { TELEGRAM_ID, TelegramApprovalError, bounded, isUniqueViolation } from "./errors.js";
import { approvalText, decidedText, finalText, staleText, type FinalOutcome } from "./format.js";
import type { PgPool } from "./pg.js";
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

/**
 * The Telegram side of an approval, shared by the channel and the update handler: send the prompt and record the
 * delivery, show the interim "decision received" state, and finalize the message exactly once.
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

  async showDecided(approvalId: string, delivery: Delivery): Promise<void> {
    await this.edit(delivery, decidedText(approvalId));
  }

  async showFinal(approvalId: string, delivery: Delivery, outcome: FinalOutcome): Promise<void> {
    await this.edit(delivery, finalText(outcome, approvalId));
  }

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

    const found = await this.pool.query<IntentRow>(
      `SELECT s.status, s.draft_id, (s.expires_at > clock_timestamp()) AS live,
              (extract(epoch FROM s.expires_at) * 1000)::bigint AS expires_ms,
              u.telegram_user_id, u.telegram_chat
       FROM send_intents s JOIN users u ON u.user_id = s.user_id
       WHERE s.approval_id = $1 AND s.user_id = $2`,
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

    // Idempotent: one prompt per approval, so a retried request never produces a second set of buttons.
    if (await this.hasDelivery(req.approvalId)) return;

    const expiresAt = Number(intent.expires_ms);
    let sent: { chatId: string; messageId: string };
    try {
      sent = await bounded(
        this.transport.sendMessage({
          chatId,
          text: approvalText({
            approvalId: req.approvalId,
            accountLabel: req.accountLabel,
            accountAddress: req.accountAddress,
            recipients: req.recipients,
            bccCount: req.bccCount,
            subject: req.subject,
            attachmentNames: req.attachmentNames,
            expiresAt,
          }),
          buttons: [
            [
              { text: "Approve", callbackData: `a:${req.approvalId}` },
              { text: "Reject", callbackData: `r:${req.approvalId}` },
            ],
          ],
        }),
        this.timeoutMs,
      );
    } catch {
      throw new TelegramApprovalError("transport_failed");
    }
    const placed = { chatId: sent.chatId, messageId: sent.messageId };
    if (sent.chatId !== chatId || !TELEGRAM_ID.test(sent.messageId)) {
      await this.edit(placed, staleText());
      throw new TelegramApprovalError("transport_failed");
    }

    try {
      await this.pool.query(
        `INSERT INTO telegram_deliveries (approval_id, user_id, telegram_user_id, chat_id, message_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [req.approvalId, req.userId, intent.telegram_user_id, chatId, sent.messageId],
      );
    } catch (error) {
      // The buttons on a message with no delivery row can never be honoured, so take them away.
      await this.edit(placed, staleText());
      if (isUniqueViolation(error) && (await this.hasDelivery(req.approvalId).catch(() => false))) return;
      throw new TelegramApprovalError("delivery_not_recorded");
    }
  }

  private async hasDelivery(approvalId: string): Promise<boolean> {
    const r = await this.pool.query("SELECT 1 FROM telegram_deliveries WHERE approval_id = $1", [approvalId]);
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
