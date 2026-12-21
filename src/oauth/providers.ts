/**
 * Fixed provider endpoints, scopes and response validation for Gmail and Microsoft 365.
 *
 * Everything an endpoint URL is built from is a constant here, except the Microsoft tenant, which
 * is a validated GUID. Responses are untrusted: each field is checked before use, and ID tokens are
 * never read (their claims are not verified here), so identity comes only from provider APIs
 * called with the access token.
 */
import type { WriteCapability } from "../adapters/types.js";
import { getBearerJson, type HttpOptions } from "./http.js";
import { OAuthError, isGuid, isToken, type OAuthProvider } from "./types.js";

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
export const GMAIL_PROFILE_URL = "https://gmail.googleapis.com/gmail/v1/users/me/profile";
export const GRAPH_ME_URL = "https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName";
export const GOOGLE_ISSUER = "https://accounts.google.com";

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const GOOGLE_SCOPES: readonly string[] = [GMAIL_READONLY_SCOPE, "openid"];
export const M365_SCOPES: readonly string[] = ["Mail.Read", "User.Read", "offline_access"];

/** Refresh when fewer than this many ms of validity remain. */
export const EXPIRY_SKEW_MS = 60_000;
const MIN_EXPIRES_IN_S = 60;
const MAX_EXPIRES_IN_S = 86_400;

/** Lower-cased tenant GUID. `common`, `organizations`, `consumers`, domains and anything else are refused. */
export function validateTenant(value: unknown): string {
  if (typeof value !== "string") throw new OAuthError("invalid_request");
  const tenant = value.toLowerCase();
  if (!isGuid(tenant)) throw new OAuthError("invalid_request");
  return tenant;
}

function tenantBase(tenant: string): string {
  if (!isGuid(tenant)) throw new OAuthError("provider_error");
  return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0`;
}

export function authorizeEndpoint(provider: OAuthProvider, tenant?: string): string {
  if (provider === "gmail") return GOOGLE_AUTHORIZE_URL;
  return `${tenantBase(tenant ?? "")}/authorize`;
}

export function tokenEndpoint(provider: OAuthProvider, tenant?: string): string {
  if (provider === "gmail") return GOOGLE_TOKEN_URL;
  return `${tenantBase(tenant ?? "")}/token`;
}

export function expectedIssuer(provider: OAuthProvider, tenant?: string): string {
  return provider === "gmail" ? GOOGLE_ISSUER : `https://login.microsoftonline.com/${tenant ?? ""}/v2.0`;
}

const MODIFY = "https://www.googleapis.com/auth/gmail.modify";

export function consentGrants(current: readonly WriteCapability[], access?: WriteCapability,
  verified: readonly WriteCapability[] = ["draft","send","organize"]): WriteCapability[] {
  if (!access) return [];
  const wanted = new Set(current);
  wanted.add(access);
  if (access === "draft") wanted.delete("send");
  if (access === "send") wanted.add("draft");
  return verified.filter(g => wanted.has(g) && (g !== "send" || (wanted.has("draft") && verified.includes("draft"))));
}

const COMPOSE = "https://www.googleapis.com/auth/gmail.compose";

// Google bundles sending into compose. The caller must intersect these with
// explicit local consent even if a token includes previously approved scopes.
export function verifiedWrites(provider: OAuthProvider, scopes: readonly string[]): WriteCapability[] {
  if (provider === "gmail") {
    if (!scopes.includes(GMAIL_READONLY_SCOPE)) return [];
    const grants: WriteCapability[] = scopes.includes(COMPOSE) ? ["draft", "send"] : [];
    if (scopes.includes(MODIFY)) grants.push("organize");
    return grants;
  }
  const short = scopes.map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, "").toLowerCase());
  if (!short.includes("mail.readwrite")) return [];
  return short.includes("mail.send") ? ["draft", "send", "organize"] : ["draft", "organize"];
}

export interface AuthorizeParams {
  current?: readonly WriteCapability[];
  access?: WriteCapability;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  tenant?: string;
}

/** Browser redirect target. Always PKCE S256; Google asks for offline access, Microsoft answers in the query. */
export function buildAuthorizeUrl(provider: OAuthProvider, p: AuthorizeParams): string {
  const url = new URL(authorizeEndpoint(provider, p.tenant));
  const q = url.searchParams;
  q.set("client_id", p.clientId);
  q.set("redirect_uri", p.redirectUri);
  q.set("response_type", "code");
  q.set("state", p.state);
  q.set("code_challenge", p.codeChallenge);
  q.set("code_challenge_method", "S256");
  const wanted = consentGrants(p.current ?? [], p.access);
  if (provider === "gmail") {
    const scopes: string[] = [...GOOGLE_SCOPES];
    if (wanted.includes("draft")) scopes.push(COMPOSE);
    if (wanted.includes("organize")) scopes.push(MODIFY);
    q.set("scope", scopes.join(" "));
    q.set("access_type", "offline");
    q.set("prompt", "consent select_account");
  } else {
    const scopes = p.access ? ["Mail.ReadWrite", "User.Read", "offline_access"] : [...M365_SCOPES];
    if (wanted.includes("send")) scopes.push("Mail.Send");
    q.set("scope", scopes.join(" "));
    q.set("response_mode", "query");
    q.set("prompt", p.access ? "consent" : "select_account");
  }
  return url.toString();
}

export interface TokenSet {
  accessToken: string;
  /** Present on code exchange (required there) and on refresh when the provider rotates the token. */
  refreshToken?: string;
  expiresAt: number;
  scopes: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new OAuthError("provider_error");
  return value as Record<string, unknown>;
}

/** Validates a 200 token response. Never reads `id_token`. */
export function parseTokenResponse(json: unknown, now: number): TokenSet {
  const r = asRecord(json);
  if (typeof r.token_type !== "string" || r.token_type.toLowerCase() !== "bearer") throw new OAuthError("provider_error");
  if (!isToken(r.access_token)) throw new OAuthError("provider_error");
  const ttl = r.expires_in;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < MIN_EXPIRES_IN_S || ttl > MAX_EXPIRES_IN_S) {
    throw new OAuthError("provider_error");
  }
  if (r.refresh_token !== undefined && !isToken(r.refresh_token)) throw new OAuthError("provider_error");
  const scopes = typeof r.scope === "string" && r.scope.length <= 4096 ? r.scope.split(" ").filter((s) => s !== "") : [];
  const set: TokenSet = { accessToken: r.access_token, expiresAt: now + ttl * 1000, scopes };
  if (r.refresh_token !== undefined) set.refreshToken = r.refresh_token;
  return set;
}

/** The granted scopes must cover everything the read path needs (the user can untick boxes on Google's consent screen). */
export function hasRequiredScopes(provider: OAuthProvider, granted: readonly string[]): boolean {
  if (provider === "gmail") return GOOGLE_SCOPES.every((s) => granted.includes(s));
  const short = new Set(granted.map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, "").toLowerCase()));
  return (short.has("mail.read") || short.has("mail.readwrite")) && short.has("user.read");
}

/** OAuth error body of a failed token request: only the fixed `error` string is read. */
export function tokenErrorCode(json: unknown): string | undefined {
  if (typeof json !== "object" || json === null) return undefined;
  const e = (json as Record<string, unknown>).error;
  return typeof e === "string" && e.length <= 64 ? e : undefined;
}

const ADDRESS = /^[^\s@<>()[\]",;:\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;

/** Lower-cased mailbox address, or undefined when `value` is not a plain address. */
export function normalizeAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 254 || !ADDRESS.test(value) || !value.includes(".", value.indexOf("@"))) {
    return undefined;
  }
  return value.toLowerCase();
}

export interface Identity {
  /** Immutable provider identity (see OAuthSecret.subject). */
  subject: string;
  /** Mailbox address, lower case. */
  address: string;
}

const GOOGLE_SUB = /^[0-9A-Za-z._-]{1,255}$/;

/** Identity from provider APIs called with the new access token. */
export async function fetchIdentity(
  provider: OAuthProvider,
  accessToken: string,
  tenant: string | undefined,
  options: HttpOptions,
): Promise<Identity> {
  if (provider === "gmail") {
    const info = asRecord(await getBearerJson(GOOGLE_USERINFO_URL, accessToken, options));
    if (typeof info.sub !== "string" || !GOOGLE_SUB.test(info.sub)) throw new OAuthError("provider_error");
    const profile = asRecord(await getBearerJson(GMAIL_PROFILE_URL, accessToken, options));
    const address = normalizeAddress(profile.emailAddress);
    if (address === undefined) throw new OAuthError("provider_error");
    return { subject: info.sub, address };
  }
  if (!isGuid(tenant)) throw new OAuthError("provider_error");
  const me = asRecord(await getBearerJson(GRAPH_ME_URL, accessToken, options));
  const id = typeof me.id === "string" ? me.id.toLowerCase() : undefined;
  if (!isGuid(id)) throw new OAuthError("provider_error");
  const address = normalizeAddress(typeof me.mail === "string" && me.mail !== "" ? me.mail : me.userPrincipalName);
  if (address === undefined) throw new OAuthError("provider_error");
  return { subject: `${tenant}:${id}`, address };
}
