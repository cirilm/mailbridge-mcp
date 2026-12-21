/**
 * P1 Telegram approval module: the owner's private binding, the approval prompt with Approve and Reject
 * buttons, bounded webhook handling and finalization. The caller injects the PostgreSQL pool, the Bot API
 * transport and the `ApprovalDecisionSink`; this module installs no webhook, polls nothing, holds no bot
 * token and sends nothing by itself. See docs/approval-foundation.md and docs/telegram.md for the contracts it implements.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalChannel, ApprovalDecisionSink, TelegramBindingService } from "./approval.js";
import { createBindingService } from "./binding.js";
import { DEFAULT_TRANSPORT_TIMEOUT_MS, DeliveryUi, createApprovalChannel } from "./channel.js";
import type { PgPool } from "./pg.js";
import type { TelegramTransport } from "./transport.js";
import { createUpdateHandler } from "./updates.js";
import { createWebhookHandler } from "./webhook.js";

export type { ApprovalChannel, ApprovalDecisionSink, ApprovalRequest, TelegramBindingService } from "./approval.js";
export { TelegramApprovalError, type TelegramErrorCode } from "./errors.js";
export type { PgPool } from "./pg.js";
export { botApiTransport, type InlineButton, type TelegramTransport } from "./transport.js";

export interface TelegramApprovalDeps {
  readOnly?: boolean;
  pool: PgPool;
  transport: TelegramTransport;
  /** Records a verified Approve or Reject. It must recheck owner, chat, sender and message in its transaction. */
  sink: ApprovalDecisionSink;
  /** The webhook secret token (32 to 256 characters of A-Z a-z 0-9 _ -). */
  webhookSecret: string;
  /** The bot's username without `@`, to accept `/start@name`. */
  botUsername?: string;
  log: { warn(fields: Record<string, unknown>, msg: string): void };
  limits?: {
    transportTimeoutMs?: number;
    handlingTimeoutMs?: number;
    maxBodyBytes?: number;
    bodyTimeoutMs?: number;
    maxInFlight?: number;
  };
}

export interface TelegramApproval {
  binding: TelegramBindingService;
  channel: ApprovalChannel;
  /** Handles one parsed Telegram update. Never throws. */
  handleUpdate(update: unknown): Promise<void>;
  /** A Node HTTP handler for the webhook endpoint; mount it on the path the webhook was registered with. */
  webhook(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

export function createTelegramApproval(deps: TelegramApprovalDeps): TelegramApproval {
  const transportTimeoutMs = deps.limits?.transportTimeoutMs ?? DEFAULT_TRANSPORT_TIMEOUT_MS;
  const ui = new DeliveryUi(deps.pool, deps.transport, transportTimeoutMs);
  const binding = createBindingService(deps.pool);
  const handleUpdate = createUpdateHandler({
    pool: deps.pool,
    transport: deps.transport,
    sink: deps.sink,
    readOnly: deps.readOnly,
    binding,
    ui,
    ...(deps.botUsername === undefined ? {} : { botUsername: deps.botUsername }),
    ...(deps.limits?.handlingTimeoutMs === undefined ? {} : { handlingTimeoutMs: deps.limits.handlingTimeoutMs }),
    transportTimeoutMs,
    log: deps.log,
  });
  const webhook = createWebhookHandler({
    secret: deps.webhookSecret,
    handleUpdate,
    log: deps.log,
    ...(deps.limits?.maxBodyBytes === undefined ? {} : { maxBodyBytes: deps.limits.maxBodyBytes }),
    ...(deps.limits?.bodyTimeoutMs === undefined ? {} : { bodyTimeoutMs: deps.limits.bodyTimeoutMs }),
    ...(deps.limits?.maxInFlight === undefined ? {} : { maxInFlight: deps.limits.maxInFlight }),
  });
  return { binding, channel: createApprovalChannel(ui), handleUpdate, webhook };
}
