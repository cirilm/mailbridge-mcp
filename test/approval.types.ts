import type { ApprovalDecisionSink } from "../src/telegram/approval.js";

declare const sink: ApprovalDecisionSink;
const callback = {
  approvalId: "i",
  telegramUserId: "1",
  chatId: "1",
  decision: "approve",
} as const;

sink.onDecision({ ...callback, messageId: "42" });
// @ts-expect-error The exact callback message is required even in a bound chat.
sink.onDecision(callback);
// @ts-expect-error Telegram identifiers must be strings.
sink.onDecision({ ...callback, messageId: 42 });
