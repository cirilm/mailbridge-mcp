import type { Api } from "grammy";
import { TelegramApprovalError } from "./errors.js";

/**
 * The only Bot API surface the approval module uses, injected by the caller. Every message is plain text
 * (no parse mode, so nothing a sender controls can become markup) with link previews off. Identifiers are
 * canonical decimal strings, like the rest of the approval contracts.
 */
export interface InlineButton {
  text: string;
  callbackData: string;
}

export interface TelegramTransport {
  /** Resolves with the chat and message Telegram reports, so the caller can check where it landed. */
  sendMessage(input: {
    chatId: string;
    text: string;
    buttons?: readonly (readonly InlineButton[])[];
  }): Promise<{ chatId: string; messageId: string }>;
  /** Replaces the text and removes any inline keyboard. "Message is not modified" must resolve. */
  editMessage(input: { chatId: string; messageId: string; text: string }): Promise<void>;
  /** Answers a callback query (stops the spinner). At most one answer per query is useful. */
  answerCallback(input: { callbackQueryId: string; text?: string }): Promise<void>;
}

type ApiSubset = Pick<Api, "sendMessage" | "editMessageText" | "answerCallbackQuery">;

function canonical(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value === 0) {
    throw new TelegramApprovalError("transport_failed");
  }
  return String(value);
}

function isNotModified(error: unknown): boolean {
  const description = (error as { description?: unknown } | null)?.description;
  return typeof description === "string" && description.toLowerCase().includes("message is not modified");
}

/**
 * Adapts a grammY `Api` (or anything shaped like it) to `TelegramTransport`. Installing a webhook or polling
 * is deliberately not part of this module: the caller owns the bot and its lifecycle.
 */
export function botApiTransport(api: ApiSubset): TelegramTransport {
  const noPreview = { link_preview_options: { is_disabled: true } } as const;
  return {
    async sendMessage({ chatId, text, buttons }) {
      const sent = await api.sendMessage(chatId, text, {
        ...noPreview,
        ...(buttons === undefined
          ? {}
          : {
              reply_markup: {
                inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: b.callbackData }))),
              },
            }),
      });
      return { chatId: canonical(sent.chat.id), messageId: canonical(sent.message_id) };
    },
    async editMessage({ chatId, messageId, text }) {
      try {
        await api.editMessageText(chatId, Number(messageId), text, { ...noPreview, reply_markup: { inline_keyboard: [] } });
      } catch (error) {
        if (!isNotModified(error)) throw error;
      }
    },
    async answerCallback({ callbackQueryId, text }) {
      await api.answerCallbackQuery(callbackQueryId, { ...(text === undefined ? {} : { text }), show_alert: false, cache_time: 0 });
    },
  };
}
