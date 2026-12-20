/**
 * `credentialsFor` with token refresh.
 *
 * - Records that are not OAuth records (access token only, IMAP) are returned exactly as before.
 * - An OAuth record with a still-valid access token is answered without any provider call.
 * - Otherwise one process at a time refreshes per account, holding a Redis lock (owner-checked release).
 *   Waiters poll within a bounded time and re-read the stored credentials, using the winner's result.
 * - The refreshed credentials are written with a compare-and-swap on the exact encrypted blob that was
 *   read (user and account scoped) BEFORE the new access token is used. If the swap loses, a reconnect
 *   or another refresh got there first: the result is discarded and the row is read again.
 * - `invalid_grant` marks the account `reauth_required` with the same compare-and-swap and fails with
 *   `auth_expired`. If the swap finds different credentials, a reconnect won the race: the failure is
 *   stale, nothing is overwritten, and the new credentials are used instead.
 *
 * The refresh token never leaves this module: adapters receive `{ accessToken }` only. Errors are
 * `AdapterError`s with fixed messages; nothing from a provider is kept or logged.
 */
import { randomBytes } from "node:crypto";
import { AdapterError } from "../adapters/errors.js";
import type { Account, AdapterCredentials } from "../adapters/types.js";
import { decryptCredentials, encryptCredentials } from "../crypto/credentials.js";
import type { Store } from "../db/store.js";
import { postForm, type FetchFn } from "./http.js";
import { EXPIRY_SKEW_MS, parseTokenResponse, tokenEndpoint, tokenErrorCode } from "./providers.js";
import {
  parseOAuthSecret,
  type OAuthClient,
  type OAuthProvider,
  type OAuthSecret,
  type RedisLike,
} from "./types.js";

export const REFRESH_LOCK_TTL_MS = 30_000;
/** Longest a caller waits for another process's refresh before giving up. */
export const REFRESH_WAIT_MS = 12_000;
export const REFRESH_POLL_MS = 250;

export interface CredentialServiceDeps {
  store: Pick<Store, "getEncryptedCredentials" | "replaceCredentials" | "markReauthRequired">;
  redis: RedisLike;
  masterKey: Buffer;
  clients: Readonly<Partial<Record<OAuthProvider, OAuthClient>>>;
  fetchImpl?: FetchFn;
  now?: () => number;
  /** Replaces the real wait between lock polls (tests). */
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
  requestDeadlineMs?: number;
}

type Refreshed = { kind: "done"; credentials: AdapterCredentials } | { kind: "changed" };

export class CredentialService {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: CredentialServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async credentialsFor(userId: string, account: Account): Promise<AdapterCredentials> {
    const waitMs = this.deps.waitMs ?? REFRESH_WAIT_MS;
    const pollMs = this.deps.pollMs ?? REFRESH_POLL_MS;
    const giveUpAt = this.now() + waitMs;
    const lockKey = `mailbridge:oauth:refresh:${account.accountId}`;

    for (;;) {
      const blob = await this.deps.store.getEncryptedCredentials(userId, account.accountId);
      if (!blob) throw new Error("Credentials missing");
      const plain = decryptCredentials<unknown>(this.deps.masterKey, account.accountId, blob);
      const secret = parseOAuthSecret(plain);
      // Access-token-only and IMAP records are handed to the adapter unchanged.
      if (secret === undefined) {
        // A record that claims to be OAuth but is malformed is never handed to an adapter.
        if (typeof plain === "object" && plain !== null && (plain as { kind?: unknown }).kind === "oauth2") {
          throw new Error("Credentials invalid");
        }
        return plain as AdapterCredentials;
      }
      if (secret.expiresAt - this.now() > EXPIRY_SKEW_MS) return { accessToken: secret.accessToken };
      // A refresh token the provider already rejected is not tried again until the user reconnects.
      if (account.status === "reauth_required") throw new AdapterError("auth_expired");
      if (this.now() >= giveUpAt) throw new AdapterError("provider_error");

      const owner = randomBytes(16).toString("hex");
      let locked: boolean;
      try {
        locked = await this.deps.redis.setPx(lockKey, owner, REFRESH_LOCK_TTL_MS, true);
      } catch {
        throw new AdapterError("provider_error");
      }
      if (!locked) {
        await this.sleep(pollMs);
        continue;
      }
      try {
        // Another process may have refreshed between our read and our lock.
        const current = await this.deps.store.getEncryptedCredentials(userId, account.accountId);
        if (current !== blob) continue;
        const outcome = await this.refresh(userId, account, blob, secret);
        if (outcome.kind === "done") return outcome.credentials;
      } finally {
        await this.deps.redis.delIfEquals(lockKey, owner).catch(() => undefined);
      }
    }
  }

  private async refresh(userId: string, account: Account, blob: string, secret: OAuthSecret): Promise<Refreshed> {
    const client = this.deps.clients[secret.provider];
    if (client === undefined) throw new AdapterError("provider_error");
    let response;
    try {
      response = await postForm(
        tokenEndpoint(secret.provider, secret.tenant),
        {
          grant_type: "refresh_token",
          client_id: client.clientId,
          client_secret: client.clientSecret,
          refresh_token: secret.refreshToken,
        },
        {
          ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
          ...(this.deps.requestDeadlineMs === undefined ? {} : { deadlineMs: this.deps.requestDeadlineMs }),
        },
      );
    } catch {
      throw new AdapterError("provider_error");
    }

    if (response.status !== 200) {
      if ((response.status === 400 || response.status === 401) && tokenErrorCode(response.json) === "invalid_grant") {
        // Only while the row still holds the rejected credentials. Otherwise a reconnect replaced them
        // during this request: the failure is stale, so start over with what is stored now.
        const marked = await this.deps.store.markReauthRequired(userId, account.accountId, blob).catch(() => true);
        if (!marked) return { kind: "changed" };
        throw new AdapterError("auth_expired");
      }
      throw new AdapterError(response.status === 429 ? "rate_limited" : "provider_error");
    }

    let tokens;
    try {
      tokens = parseTokenResponse(response.json, this.now());
    } catch {
      throw new AdapterError("provider_error");
    }
    // Providers may rotate the refresh token; when they do not, the old one stays valid.
    const next: OAuthSecret = {
      ...secret,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? secret.refreshToken,
      expiresAt: tokens.expiresAt,
    };
    const nextBlob = encryptCredentials(this.deps.masterKey, account.accountId, next);
    let swapped: boolean;
    try {
      swapped = await this.deps.store.replaceCredentials(userId, account.accountId, blob, nextBlob);
    } catch {
      // Persisting failed: using the new access token would lose a rotated refresh token.
      throw new AdapterError("provider_error");
    }
    // Lost the race to a reconnect or another refresh: their credentials are authoritative.
    return swapped ? { kind: "done", credentials: { accessToken: next.accessToken } } : { kind: "changed" };
  }
}
