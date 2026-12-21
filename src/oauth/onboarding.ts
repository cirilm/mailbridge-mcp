/**
 * Own-mailbox onboarding for Gmail and Microsoft 365, independent of HTTP.
 *
 * Flow: `start` (authenticated, bearer) -> one-time launch URL on this server -> `launch` (sets the
 * browser binding cookie value, redirects to the provider) -> `callback` (checks state and binding,
 * exchanges the code with PKCE, reads identity from provider APIs, stores the account).
 *
 * Nothing here logs or throws provider text, tokens, codes or URLs: failures are `OAuthError`s with
 * fixed messages.
 */
import { randomUUID } from "node:crypto";
import { decryptCredentials, encryptCredentials } from "../crypto/credentials.js";
import type { ConnectPlan, ExistingAccount, Store } from "../db/store.js";
import { postForm, type FetchFn } from "./http.js";
import {
  buildAuthorizeUrl, consentGrants,
  expectedIssuer,
  fetchIdentity,
  hasRequiredScopes,
  parseTokenResponse,
  tokenEndpoint,
  validateTenant,
  verifiedWrites,
} from "./providers.js";
import { OAuthSessions, pkceChallenge, randomValue, sameHash, sha256Hex, type WriteConsent } from "./sessions.js";
import { OAuthError, parseOAuthSecret, type OAuthClient, type OAuthFailure, type OAuthProvider, type OAuthSecret } from "./types.js";

/** Whole callback (code exchange plus identity lookups). */
export const CALLBACK_DEADLINE_MS = 30_000;

export interface OnboardingDeps {
  readOnly?: boolean;
  mailboxTenants?: ReadonlySet<string>;
  organizeEnabled?: boolean;
  /** Validated public origin, e.g. `https://mail.example.com` (see `publicOrigin`). */
  origin: string;
  clients: Readonly<Partial<Record<OAuthProvider, OAuthClient>>>;
  sessions: OAuthSessions;
  store: Pick<Store, "connectOAuthAccount" | "getAccount">;
  masterKey: Buffer;
  fetchImpl?: FetchFn;
  now?: () => number;
  /** Per-request deadline for provider calls (tests lower it). */
  requestDeadlineMs?: number;
}

export interface CallbackParams {
  code?: string;
  state: string;
  /** Provider reported an error (user denied, admin policy, ...). Its text is never used. */
  providerError: boolean;
  /** RFC 9207 `iss`, when the provider sent one. */
  issuer?: string;
}

export type CallbackResult =
  | { ok: true; created: boolean }
  | {
      ok: false;
      code: OAuthFailure;
      /** True once the attempt was matched to this browser: the binding cookie is then spent and should be cleared. */
      clearBinding: boolean;
    };

/** `PUBLIC_URL` reduced to an origin. Only https, or http on a loopback host for local development, and no path. */
export function publicOrigin(publicUrl: string): string {
  let url: URL;
  try {
    url = new URL(publicUrl);
  } catch {
    throw new Error("PUBLIC_URL is not a valid URL");
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.pathname !== "/"
  ) {
    throw new Error("PUBLIC_URL must be an https origin (or http on localhost) without a path for OAuth");
  }
  return url.origin;
}

export function callbackUrl(origin: string, provider: OAuthProvider): string {
  return `${origin}/oauth/${provider}/callback`;
}

export function launchUrl(origin: string, provider: OAuthProvider, ticket: string): string {
  return `${origin}/oauth/${provider}/launch?ticket=${ticket}`;
}

export class OAuthOnboarding {
  private readonly now: () => number;

  constructor(private readonly deps: OnboardingDeps) {
    this.now = deps.now ?? Date.now;
  }

  allowsWrites(): boolean {
    return !this.deps.readOnly;
  }

  private allowed(provider: OAuthProvider, tenant?: string, consent?: WriteConsent): boolean {
    if (consent && !this.allowsWrites()) return false;
    return provider !== "m365" || !this.deps.mailboxTenants || (!!tenant && this.deps.mailboxTenants.has(tenant));
  }

  isConfigured(provider: OAuthProvider): boolean {
    return this.deps.clients[provider] !== undefined;
  }

  /**
   * Called after bearer authentication. `tenant` is required for Microsoft 365 and must be a tenant
   * GUID; it is refused for Gmail. Returns the one-time launch URL.
   */
  async start(userId: string, provider: OAuthProvider, tenant?: unknown, consent?: WriteConsent): Promise<string> {
    if (!this.isConfigured(provider)) throw new OAuthError("not_configured");
    let tenantId: string | undefined;
    if (provider === "m365") tenantId = validateTenant(tenant);
    else if (tenant !== undefined) throw new OAuthError("invalid_request");
    if (!this.allowed(provider, tenantId, consent)) throw new OAuthError("forbidden");
    const record = tenantId === undefined ? { userId, provider } : { userId, provider, tenant: tenantId };
    if (consent) {
      if (consent.access === "organize" && !this.deps.organizeEnabled) throw new OAuthError("not_configured");
      const row = await this.deps.store.getAccount(userId, consent.accountId);
      if (!row || row.userId !== userId || row.provider !== provider || row.mailboxType !== "own") throw new OAuthError("conflict");
      if (consent.access === "organize" && !row.organizeEnabled) throw new OAuthError("conflict");
      consent = { ...consent, revision: row.consentRevision };
    }
    const ticket = await this.deps.sessions.createTicket({ ...record, consent });
    return launchUrl(this.deps.origin, provider, ticket);
  }

  /**
   * Consumes the ticket and prepares the provider redirect. `binding` is a fresh random value for the
   * browser cookie; only its hash is stored, and it is unrelated to the state, the ticket and the verifier.
   */
  async launch(provider: OAuthProvider, ticket: string): Promise<{ location: string; binding: string }> {
    const client = this.deps.clients[provider];
    const record = await this.deps.sessions.consumeTicket(ticket);
    if (record === null || record.provider !== provider) throw new OAuthError("state_invalid");
    if (client === undefined) throw new OAuthError("not_configured");

    if (!this.allowed(provider, record.tenant, record.consent)) throw new OAuthError("forbidden");
    const consent = record.consent;
    const row = consent && await this.deps.store.getAccount(record.userId, consent.accountId);
    if (consent && (!row || row.userId !== record.userId || row.provider !== provider || row.mailboxType !== "own" ||
        row.consentRevision !== consent.revision ||
        (consent.access === "organize" && (!row.organizeEnabled || !this.deps.organizeEnabled)))) throw new OAuthError("conflict");
    const binding = randomValue();
    const codeVerifier = randomValue();
    const state = await this.deps.sessions.createState({
      ...record,
      bindingHash: sha256Hex(binding),
      codeVerifier,
    });
    const location = buildAuthorizeUrl(provider, {
      clientId: client.clientId,
      current: row?.grantedCapabilities,
      access: record.consent?.access,
      redirectUri: callbackUrl(this.deps.origin, provider),
      state,
      codeChallenge: pkceChallenge(codeVerifier),
      ...(record.tenant === undefined ? {} : { tenant: record.tenant }),
    });
    return { location, binding };
  }

  async callback(
    provider: OAuthProvider,
    params: CallbackParams,
    binding: string | undefined,
    signal?: AbortSignal,
  ): Promise<CallbackResult> {
    const client = this.deps.clients[provider];
    if (client === undefined) return { ok: false, code: "not_configured", clearBinding: false };

    // The state is spent first, whatever happens next: a second request with it always fails.
    const record = await this.deps.sessions.consumeState(params.state);
    if (record === null || record.provider !== provider) return { ok: false, code: "state_invalid", clearBinding: false };
    if (binding === undefined || !sameHash(sha256Hex(binding), record.bindingHash)) {
      return { ok: false, code: "state_invalid", clearBinding: false };
    }
    const fail = (code: OAuthFailure): CallbackResult => ({ ok: false, code, clearBinding: true });

    if (!this.allowed(provider, record.tenant, record.consent)) return fail("forbidden");
    if (params.issuer !== undefined && params.issuer !== expectedIssuer(provider, record.tenant)) return fail("state_invalid");
    if (params.providerError) return fail("denied");
    if (params.code === undefined) return fail("invalid_request");

    try {
      const http = {
        ...(this.deps.fetchImpl === undefined ? {} : { fetchImpl: this.deps.fetchImpl }),
        ...(signal === undefined ? {} : { signal }),
        ...(this.deps.requestDeadlineMs === undefined ? {} : { deadlineMs: this.deps.requestDeadlineMs }),
      };
      const exchange = await postForm(
        tokenEndpoint(provider, record.tenant),
        {
          grant_type: "authorization_code",
          client_id: client.clientId,
          client_secret: client.clientSecret,
          code: params.code,
          redirect_uri: callbackUrl(this.deps.origin, provider),
          code_verifier: record.codeVerifier,
        },
        http,
      );
      if (exchange.status !== 200) return fail(exchange.status >= 400 && exchange.status < 500 ? "denied" : "provider_error");
      const tokens = parseTokenResponse(exchange.json, this.now());
      if (tokens.refreshToken === undefined || !hasRequiredScopes(provider, tokens.scopes)) return fail("denied");

      const grants = verifiedWrites(provider, tokens.scopes);
      const consent = record.consent;
      if (consent && !grants.includes(consent.access)) return fail("denied");
      const identity = await fetchIdentity(provider, tokens.accessToken, record.tenant, http);
      if (provider === "m365" && this.deps.mailboxTenants) {
        // Graph /me supplies the object ID. The tenant in the immutable subject comes
        // from the tenant-specific token endpoint, never an unverified token claim.
        const [tenant] = identity.subject.split(":");
        if (tenant !== record.tenant || !this.allowed(provider, tenant)) return fail("forbidden");
      }
      const base = {
        kind: "oauth2" as const,
        subject: identity.subject,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      };
      let secret: OAuthSecret;
      if (provider === "gmail") secret = { ...base, provider };
      else if (record.tenant !== undefined) secret = { ...base, provider, tenant: record.tenant };
      else return fail("internal");

      const outcome = await this.deps.store.connectOAuthAccount({
        userId: record.userId,
        provider,
        address: identity.address,
        plan: (existing) => {
          if (consent && (existing?.accountId !== consent.accountId || existing.consentRevision !== consent.revision ||
              (consent.access === "organize" && (!this.deps.organizeEnabled || !existing.organizeEnabled)))) return { kind: "reject" };
          const plan = this.plan(provider, existing, secret);
          if (plan.kind === "reject") return plan;
          return { ...plan, grantedCapabilities: consentGrants(existing?.grantedCapabilities ?? [], consent?.access, grants) };
        },
      });
      if (outcome.kind === "rejected") return fail("conflict");
      return { ok: true, created: outcome.created };
    } catch (err) {
      return fail(err instanceof OAuthError ? err.code : "internal");
    }
  }

  /**
   * Runs inside the store's transaction with the locked account row. A new account gets a fresh UUID
   * before encryption (the id is the AAD). An existing account is reconnected only when it is an own
   * mailbox of the same provider whose stored immutable subject equals the new one; a record without
   * a subject (older access-token-only or IMAP records) or one that cannot be read is refused.
   */
  private plan(provider: OAuthProvider, existing: ExistingAccount | null, secret: OAuthSecret): ConnectPlan {
    if (existing === null) {
      const accountId = randomUUID();
      return { kind: "write", accountId, credentials: encryptCredentials(this.deps.masterKey, accountId, secret) };
    }
    if (existing.provider !== provider || existing.mailboxType !== "own") return { kind: "reject" };
    let stored: OAuthSecret | undefined;
    try {
      stored = parseOAuthSecret(decryptCredentials(this.deps.masterKey, existing.accountId, existing.credentials));
    } catch {
      return { kind: "reject" };
    }
    if (stored === undefined || stored.provider !== provider || stored.subject !== secret.subject) return { kind: "reject" };
    return {
      kind: "write",
      accountId: existing.accountId,
      credentials: encryptCredentials(this.deps.masterKey, existing.accountId, secret),
    };
  }
}
