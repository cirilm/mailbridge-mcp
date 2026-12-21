/**
 * Fixed, provider-free failures of the Telegram approval module. The message is looked up from the code, so
 * nothing from Telegram, PostgreSQL or a caller (ids, subjects, addresses, SQL) can end up in an error or a log.
 */
export type TelegramErrorCode =
  | "invalid_request"
  | "not_pending"
  | "not_bound"
  | "binding_unavailable"
  | "transport_failed"
  | "delivery_not_recorded"
  | "timeout";

const MESSAGES: Readonly<Record<TelegramErrorCode, string>> = {
  invalid_request: "The approval request is malformed.",
  not_pending: "The approval is not pending.",
  not_bound: "The owner has no private Telegram binding.",
  binding_unavailable: "A binding code cannot be issued for this user.",
  transport_failed: "Telegram did not accept the request.",
  delivery_not_recorded: "The Telegram delivery could not be recorded.",
  timeout: "The Telegram operation timed out.",
};

export class TelegramApprovalError extends Error {
  constructor(readonly code: TelegramErrorCode) {
    super(MESSAGES[code]);
    this.name = "TelegramApprovalError";
  }
}

/** Rejects with `timeout` when `work` has not settled after `ms`. The work itself is not cancelled. */
export function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TelegramApprovalError("timeout")), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** True for PostgreSQL unique violations (SQLSTATE 23505). */
export function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/** Telegram identifiers are canonical positive decimal strings. */
export const TELEGRAM_ID = /^[1-9][0-9]{0,18}$/;
