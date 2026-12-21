/**
 * How a failed final edit is treated. Only a Telegram answer that says the message cannot be edited at all ends
 * the retries; anything else (network trouble, a timeout, a rate limit, a 5xx, wording this module does not know)
 * leaves the edit possible and is retried with a bounded backoff, because the buttons may still be on screen.
 */
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 15 * 60_000;
/** The longest wait a Telegram `retry_after` can impose. */
export const RETRY_AFTER_MAX_MS = 60 * 60_000;

export type EditFailure =
  | { kind: "permanent" }
  | { kind: "retry"; retryAfterMs?: number };

const PERMANENT = [/message to edit not found/i, /message can't be edited/i, /message_id_invalid/i];

function field(error: unknown, name: string): unknown {
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>)[name] : undefined;
}

export function classifyEditFailure(error: unknown): EditFailure {
  const code = field(error, "error_code");
  const description = field(error, "description");
  if (code === 400 && typeof description === "string" && PERMANENT.some((p) => p.test(description))) {
    return { kind: "permanent" };
  }
  if (code === 429) {
    const seconds = field(field(error, "parameters"), "retry_after");
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
      return { kind: "retry", retryAfterMs: Math.min(Math.ceil(seconds * 1000), RETRY_AFTER_MAX_MS) };
    }
  }
  return { kind: "retry" };
}

/** Delay before the next attempt once `attempts` edits have been tried: 5 s doubling to a 15 minute ceiling, or a longer `retry_after`. */
export function backoffMs(attempts: number, retryAfterMs?: number): number {
  const exponent = Math.min(Math.max(attempts - 1, 0), 20);
  const backoff = Math.min(BACKOFF_BASE_MS * 2 ** exponent, BACKOFF_MAX_MS);
  return Math.min(Math.max(backoff, retryAfterMs ?? 0), RETRY_AFTER_MAX_MS);
}
