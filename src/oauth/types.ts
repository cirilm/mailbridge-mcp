/** Shared types for own-mailbox OAuth onboarding and token refresh. */

export type OAuthProvider = "gmail" | "m365";
export const OAUTH_PROVIDERS: readonly OAuthProvider[] = ["gmail", "m365"];

export function isOAuthProvider(value: unknown): value is OAuthProvider {
  return value === "gmail" || value === "m365";
}

/**
 * The only Redis operations OAuth needs. Production wraps ioredis (redis.ts); tests pass a fake.
 * Each method is a single atomic Redis command, so single use and lock ownership do not depend on
 * a read followed by a write.
 */
export interface RedisLike {
  incrementWindow?(key:string, ttlMs:number): Promise<number>;
  /** `SET key value PX ttlMs [NX]`. Resolves true when the value was stored. */
  setPx(key: string, value: string, ttlMs: number, onlyIfAbsent: boolean): Promise<boolean>;
  /** `GETDEL`: atomic read and delete. */
  getDel(key: string): Promise<string | null>;
  /** Deletes `key` only while it still holds `value` (owner-checked lock release). */
  delIfEquals(key: string, value: string): Promise<boolean>;
}

/** Failure classes of the browser-facing flow. Each has one fixed message; nothing else is ever shown or logged. */
export type OAuthFailure =
  | "invalid_request"
  | "forbidden"
  | "unauthorized"
  | "not_configured"
  | "state_invalid"
  | "denied"
  | "provider_error"
  | "conflict"
  | "internal";

const MESSAGES: Readonly<Record<OAuthFailure, string>> = {
  invalid_request: "The request is not valid.",
  forbidden: "This connection is not allowed.",
  unauthorized: "Authentication is required.",
  not_configured: "Mailbox connection is not available for this provider.",
  state_invalid: "The connection attempt is invalid or has expired. Start again.",
  denied: "The provider did not grant access. Start again.",
  provider_error: "The mail provider did not complete the request. Try again later.",
  conflict: "This mailbox cannot be connected to this account.",
  internal: "The request could not be completed.",
};

export class OAuthError extends Error {
  readonly code: OAuthFailure;
  constructor(code: OAuthFailure) {
    super(MESSAGES[code]);
    this.name = "OAuthError";
    this.code = code;
  }
}

export function messageFor(code: OAuthFailure): string {
  return MESSAGES[code];
}

/**
 * Plaintext of the encrypted credential envelope for an onboarded OAuth account. Older records
 * (access token only, IMAP) have none of these fields and are returned to adapters untouched.
 */
export interface OAuthSecret {
  kind: "oauth2";
  provider: OAuthProvider;
  /** Immutable provider identity: Google `sub`, or `<tenant>:<Graph user id>` for Microsoft. */
  subject: string;
  /** Microsoft tenant GUID (lower case). Present exactly when `provider` is `m365`. */
  tenant?: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

const HEADER_SAFE = /^[\x21-\x7e]{1,8192}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isToken(value: unknown): value is string {
  return typeof value === "string" && HEADER_SAFE.test(value);
}

export function isGuid(value: unknown): value is string {
  return typeof value === "string" && GUID.test(value) && value !== "00000000-0000-0000-0000-000000000000";
}

/** Returns the secret when `value` has exactly the OAuth record shape, otherwise undefined (legacy or malformed). */
export function parseOAuthSecret(value: unknown): OAuthSecret | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.kind !== "oauth2" || !isOAuthProvider(v.provider)) return undefined;
  if (typeof v.subject !== "string" || v.subject.length < 1 || v.subject.length > 512) return undefined;
  if (!isToken(v.accessToken) || !isToken(v.refreshToken)) return undefined;
  if (typeof v.expiresAt !== "number" || !Number.isFinite(v.expiresAt)) return undefined;
  if (v.provider === "m365") {
    if (!isGuid(v.tenant)) return undefined;
    return {
      kind: "oauth2",
      provider: "m365",
      subject: v.subject,
      tenant: v.tenant,
      accessToken: v.accessToken,
      refreshToken: v.refreshToken,
      expiresAt: v.expiresAt,
    };
  }
  if (v.tenant !== undefined) return undefined;
  return {
    kind: "oauth2",
    provider: "gmail",
    subject: v.subject,
    accessToken: v.accessToken,
    refreshToken: v.refreshToken,
    expiresAt: v.expiresAt,
  };
}
