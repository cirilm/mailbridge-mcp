import type { ApprovalDecisionSink, TelegramBindingService } from "./approval.js";
import { CALLBACK_DATA, type DeliveryUi } from "./channel.js";
import { TELEGRAM_ID, bounded } from "./errors.js";
import type { FinalOutcome } from "./format.js";
import type { PgPool } from "./pg.js";
import type { TelegramTransport } from "./transport.js";
import { BINDING_CODE } from "./binding.js";

export const DEFAULT_HANDLING_TIMEOUT_MS = 12_000;
const SEEN_LIMIT = 512;

/** Fixed user-facing texts. None repeats anything the sender supplied. */
const TEXT = {
  invalid: "This request is not valid.",
  notProcessed: "This request could not be processed. It may have expired or already been handled.",
  stillProcessing: "Still processing. Check the message in a moment.",
  approved: "Approval recorded.",
  rejected: "Rejected.",
  alreadyApproved: "Already approved. Waiting for the send result.",
  expired: "This request has expired.",
  done: "This request has already been handled.",
  startHelp: "Ask your MailBridge operator for a one-time code and send /start followed by the code here.",
  bound: "Telegram is connected. Send approvals will appear here.",
  bindInvalid: "This code is invalid or has expired. Ask your MailBridge operator for a new one.",
  bindFailed: "Could not connect right now. Please try again.",
} as const;

export interface UpdateHandlerDeps {
  readOnly?: boolean;
  pool: PgPool;
  transport: TelegramTransport;
  sink: ApprovalDecisionSink;
  binding: TelegramBindingService;
  ui: DeliveryUi;
  /** The bot's username without `@`; a `/start@name` suffix is accepted only when it matches. */
  botUsername?: string;
  handlingTimeoutMs?: number;
  transportTimeoutMs: number;
  log: { warn(fields: Record<string, unknown>, msg: string): void };
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function tgId(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return String(value);
}

interface Sender {
  userId: string;
  chatId: string;
  chatType: string;
  messageId: string;
}

/** Reads `from`, the message and its chat. Anything missing, a bot, or not canonical makes it undefined. */
function sender(from: unknown, message: unknown): Sender | undefined {
  const f = obj(from);
  const m = obj(message);
  const chat = obj(m?.chat);
  if (f === undefined || m === undefined || chat === undefined) return undefined;
  const userId = tgId(f.id);
  const chatId = tgId(chat.id);
  const messageId = tgId(m.message_id);
  if (f.is_bot === true || userId === undefined || chatId === undefined || messageId === undefined) return undefined;
  if (typeof chat.type !== "string") return undefined;
  return { userId, chatId, chatType: chat.type, messageId };
}

interface DeliveryRow {
  user_id: string;
  telegram_user_id: string;
  chat_id: string;
  message_id: string;
  outcome: FinalOutcome | null;
  bound_user_id: string | null;
  bound_chat_id: string | null;
  status: string;
  expired: boolean;
}

function outcomeOf(status: string): FinalOutcome | undefined {
  switch (status) {
    case "sent":
    case "rejected":
    case "expired":
    case "failed":
      return status;
    case "unknown":
      return "failed";
    default:
      return undefined;
  }
}

function outcomeNote(outcome: FinalOutcome): string {
  return outcome === "expired" ? TEXT.expired : TEXT.done;
}

/**
 * Handles parsed Telegram updates: `/start <code>` in a private chat and the two approval buttons. It never
 * throws, installs nothing and polls nothing; the webhook handler (or a caller's own bot) feeds it updates.
 *
 * A button press is honoured only when the delivery recorded for that exact message (approval, owner, chat,
 * message and Telegram sender) matches the callback and the owner's current private binding. Every mismatch is
 * answered with the same fixed text, so nothing reveals whether an approval exists. The decision sink then
 * rechecks all of it again inside its own transaction. An expired pending approval is closed only by a
 * conditional pending-to-expired update. After the deadline the callback gets a single "still processing"
 * answer, a late result is not answered twice, and the update stays in flight until the slow work settles.
 * The message is only edited to close it, never to show an interim state.
 */
export function createUpdateHandler(deps: UpdateHandlerDeps): (update: unknown) => Promise<void> {
  const timeoutMs = deps.handlingTimeoutMs ?? DEFAULT_HANDLING_TIMEOUT_MS;
  const seen = new Set<number>();

  const reply = async (chatId: string, text: string): Promise<void> => {
    try {
      await bounded(deps.transport.sendMessage({ chatId, text }), deps.transportTimeoutMs);
    } catch {
      deps.log.warn({}, "telegram reply failed");
    }
  };

  async function onStart(update: Json): Promise<void> {
    const message = obj(update.message);
    const who = sender(message?.from, message);
    if (who === undefined || who.chatType !== "private" || who.userId !== who.chatId) return;
    const text = message?.text;
    if (typeof text !== "string" || text.length > 128) return;
    const match = /^\/start(?:@([A-Za-z0-9_]{1,64}))?(?: +([A-Za-z0-9_-]{1,64}))?$/.exec(text);
    if (match === null) return;
    const [, atName, payload] = match;
    if (atName !== undefined && atName.toLowerCase() !== deps.botUsername?.toLowerCase()) return;
    if (payload === undefined) {
      await reply(who.chatId, TEXT.startHelp);
      return;
    }
    if (!BINDING_CODE.test(payload)) {
      await reply(who.chatId, TEXT.bindInvalid);
      return;
    }
    try {
      const result = await deps.binding.consume(payload, { userId: who.userId, chatId: who.chatId, chatType: who.chatType });
      await reply(who.chatId, result === "bound" ? TEXT.bound : TEXT.bindInvalid);
    } catch {
      deps.log.warn({}, "telegram binding failed");
      await reply(who.chatId, TEXT.bindFailed);
    }
  }

  /**
   * Moves an expired pending intent to `expired` and returns the intent's status as the database has it now:
   * `expired` when this call or another writer closed it, or whatever else it became.
   *
   * One statement does both the conditional update and its `send_draft`/`expired` audit row, the same way the
   * core's own expiry does. Only the writer whose update matches (the row is still pending and due) gets a row
   * back, so exactly one audit row exists however many presses and core sweeps race for the same intent.
   */
  async function expireIfDue(approvalId: string, userId: string): Promise<string | undefined> {
    const moved = await deps.pool.query<{ status: string }>(
      `WITH moved AS (
         UPDATE send_intents SET status = 'expired'
         WHERE approval_id = $1 AND user_id = $2 AND status = 'pending' AND expires_at <= clock_timestamp()
         RETURNING user_id, account_id, status
       ), audit AS (
         INSERT INTO audit_log (user_id, account_id, tool, result)
         SELECT user_id, account_id, 'send_draft', 'expired' FROM moved
       )
       SELECT status FROM moved`,
      [approvalId, userId],
    );
    if (moved.rows[0] !== undefined) return moved.rows[0].status;
    const current = await deps.pool.query<{ status: string }>(
      "SELECT status FROM send_intents WHERE approval_id = $1 AND user_id = $2",
      [approvalId, userId],
    );
    return current.rows[0]?.status;
  }

  async function onCallback(query: Json): Promise<void> {
    const queryId = query.id;
    if (typeof queryId !== "string" || queryId === "" || queryId.length > 256) return;
    let answered = false;
    const answer = async (text: string): Promise<void> => {
      if (answered) return;
      answered = true;
      try {
        await bounded(deps.transport.answerCallback({ callbackQueryId: queryId, text }), deps.transportTimeoutMs);
      } catch {
        deps.log.warn({}, "telegram callback answer failed");
      }
    };

    if (deps.readOnly) return answer(TEXT.invalid);
    const body = async (): Promise<void> => {
      const who = sender(query.from, query.message);
      const data = typeof query.data === "string" ? CALLBACK_DATA.exec(query.data) : null;
      if (
        who === undefined ||
        data === null ||
        who.chatType !== "private" ||
        who.userId !== who.chatId ||
        !TELEGRAM_ID.test(who.messageId)
      ) {
        await answer(TEXT.invalid);
        return;
      }
      const decision = data[1] === "a" ? "approve" : "reject";
      const approvalId = data[2] as string;

      const found = await deps.pool.query<DeliveryRow>(
        `SELECT d.user_id, d.telegram_user_id, d.chat_id, d.message_id, d.outcome,
                u.telegram_user_id AS bound_user_id, u.telegram_chat AS bound_chat_id,
                s.status, (s.expires_at <= clock_timestamp()) AS expired
         FROM telegram_deliveries d
         JOIN users u ON u.user_id = d.user_id
         JOIN send_intents s ON s.approval_id = d.approval_id AND s.user_id = d.user_id
         WHERE d.approval_id = $1 AND d.chat_id = $2 AND d.message_id = $3`,
        [approvalId, who.chatId, who.messageId],
      );
      const row = found.rows[0];
      if (
        row === undefined ||
        row.chat_id !== who.chatId ||
        row.message_id !== who.messageId ||
        row.telegram_user_id !== who.userId ||
        row.bound_user_id !== who.userId ||
        row.bound_chat_id !== who.chatId
      ) {
        await answer(TEXT.invalid);
        return;
      }
      const delivery = { chatId: row.chat_id, messageId: row.message_id };

      // Already closed, or closed in the database but the message still shows buttons: repair, never decide.
      const closed = row.outcome ?? outcomeOf(row.status);
      if (closed !== undefined) {
        await answer(outcomeNote(closed));
        if (row.outcome === null) await deps.ui.finalize(approvalId, closed).catch(() => undefined);
        else await deps.ui.showFinal(approvalId, delivery, closed);
        return;
      }
      if (row.status === "approved" || row.status === "sending") {
        await answer(TEXT.alreadyApproved);
        return;
      }
      if (row.expired) {
        // The snapshot above is not authoritative. Only the conditional pending-to-expired update, or a fresh
        // read of what another writer did meanwhile, decides how the message is closed.
        const status = await expireIfDue(approvalId, row.user_id);
        const settled = status === undefined ? undefined : outcomeOf(status);
        if (settled !== undefined) {
          await answer(outcomeNote(settled));
          await deps.ui.finalize(approvalId, settled).catch(() => undefined);
        } else if (status === "approved" || status === "sending") {
          await answer(TEXT.alreadyApproved);
        } else {
          await answer(TEXT.notProcessed);
        }
        return;
      }

      try {
        await deps.sink.onDecision({
          approvalId,
          decision,
          telegramUserId: who.userId,
          chatId: who.chatId,
          messageId: who.messageId,
        });
      } catch {
        await answer(TEXT.notProcessed);
        return;
      }
      await answer(decision === "approve" ? TEXT.approved : TEXT.rejected);
      // An approval is closed by whoever reports the send result; editing the message here could overwrite it.
      if (decision === "reject") await deps.ui.finalize(approvalId, "rejected").catch(() => undefined);
    };

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), timeoutMs);
    });
    const work = body().catch(async () => {
      deps.log.warn({}, "telegram callback failed");
      await answer(TEXT.notProcessed);
    });
    try {
      if ((await Promise.race([work.then(() => "done" as const), deadline])) === "late") {
        await answer(TEXT.stillProcessing);
        // The slow work is not abandoned: the caller (and so the webhook's in-flight slot) stays occupied until it
        // settles. Its own answers are suppressed, so the callback is answered exactly once.
        await work;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return async function handleUpdate(raw: unknown): Promise<void> {
    const update = obj(raw);
    if (update === undefined) return;
    const updateId = update.update_id;
    if (typeof updateId === "number" && Number.isSafeInteger(updateId)) {
      if (seen.has(updateId)) return;
      seen.add(updateId);
      if (seen.size > SEEN_LIMIT) seen.delete(seen.values().next().value as number);
    }
    try {
      if (obj(update.callback_query) !== undefined) await onCallback(update.callback_query as Json);
      else if (obj(update.message) !== undefined) await onStart(update);
    } catch {
      deps.log.warn({}, "telegram update failed");
    }
  };
}
