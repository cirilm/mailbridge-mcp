import { NotImplementedError } from "./types.js";

/**
 * Error contract shared by all provider adapters.
 *
 * An AdapterError carries only a code and a fixed, safe message. It never keeps the
 * original error, URL, response body, token or any message content, so it can be
 * returned to MCP clients and written to logs unchanged.
 */
export type AdapterErrorCode =
  | "policy_blocked"
  | "insufficient_scope"
  | "draft_changed"
  | "invalid_draft"
  | "send_unknown"
  | "auth_expired"
  | "not_found"
  | "rate_limited"
  | "too_large"
  | "provider_error"
  | "not_implemented"
  | "unsupported_content";

const SAFE_MESSAGES: Readonly<Record<AdapterErrorCode, string>> = {
  policy_blocked: "The mailbox policy does not allow this action.",
  insufficient_scope: "Reconnect the account with the required mail permissions.",
  draft_changed: "The draft changed after review. Request a new approval.",
  invalid_draft: "The draft cannot be verified for sending.",
  send_unknown: "Delivery is uncertain. Check the mailbox before taking further action.",
  auth_expired: "The mailbox credentials are expired or were rejected. Reconnect the account.",
  not_found: "The requested item was not found or is no longer valid.",
  rate_limited: "The mail provider is rate limiting requests. Try again later.",
  too_large: "The message or provider response exceeds the size limit.",
  provider_error: "The mail provider returned an error or an unusable response.",
  not_implemented: "This operation is not implemented for this provider yet.",
  unsupported_content: "This attachment cannot be returned in the requested form.",
};

export class AdapterError extends Error {
  readonly code: AdapterErrorCode;

  constructor(code: AdapterErrorCode) {
    super(SAFE_MESSAGES[code]);
    this.name = "AdapterError";
    this.code = code;
  }
}

/**
 * Maps a provider HTTP status to an AdapterError. Only the status is used, never the body.
 *
 * 403 is ambiguous: providers use it for expired or revoked credentials but also for missing
 * scopes, policy blocks and quota. Telling them apart would need the error body, which is never
 * parsed, so 403 maps to `provider_error`. Only 401 means the credentials were rejected.
 */
export function errorFromStatus(status: number): AdapterError {
  switch (status) {
    case 401:
      return new AdapterError("auth_expired");
    case 404:
      return new AdapterError("not_found");
    case 413:
      return new AdapterError("too_large");
    case 429:
      return new AdapterError("rate_limited");
    default:
      return new AdapterError("provider_error");
  }
}

/**
 * Converts anything thrown by adapter or SDK code into an AdapterError.
 * Unknown errors become `provider_error`; the original is dropped.
 */
export function toAdapterError(err: unknown): AdapterError {
  if (err instanceof AdapterError) return err;
  if (err instanceof NotImplementedError) return new AdapterError("not_implemented");
  const status = httpStatusOf(err);
  return status === undefined ? new AdapterError("provider_error") : errorFromStatus(status);
}

/** Reads an HTTP status from SDK-style errors (`status`, `statusCode` or `code`). */
function httpStatusOf(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const fields = err as Record<string, unknown>;
  for (const key of ["status", "statusCode", "code"]) {
    const value = fields[key];
    const status = typeof value === "string" && /^\d{3}$/.test(value) ? Number(value) : value;
    if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
      return status;
    }
  }
  return undefined;
}
