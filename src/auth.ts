import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { z } from "zod";
import type { Store } from "./db/store.js";
import type { VerifiedIdentity } from "./db/identity.js";

const optional = z.string().optional();
export const authFields = {
  SIGNUP_ENABLED:z.enum(["true","false"]).optional(), SIGNUP_CLIENT_ID:optional, SIGNUP_CLIENT_SECRET:optional,
  QUOTA_PER_MINUTE:optional, PREAUTH_PER_MINUTE:optional, SIGNUP_PER_MINUTE:optional,
  AUTH_MODE: z.enum(["private","public"]).optional(), SQL_BEARER_ENABLED: z.enum(["true","false"]).optional(),
  OIDC_ISSUER: optional, OIDC_PROVIDERS: optional, GOOGLE_ELIGIBILITY: optional, MICROSOFT_TENANTS: optional,
  CLAIM_PROVIDER: optional, CLAIM_GOOGLE_SUB: optional, CLAIM_MICROSOFT_TID: optional, CLAIM_MICROSOFT_OID: optional,
};
const schema = z.object(authFields);
export type AuthEnv = z.infer<typeof schema> & {
  PUBLIC_URL: string;
  READ_ONLY_MODE?: "true" | "false";
  RESTRICT_M365_MAILBOX_TENANTS?: "true" | "false";
};
export const scopes = ["read","draft","send","connect","organize","notify"];
export type Grant = { userId: string; scopes: string[] };
export type Authenticate = (token: string) => Promise<Grant | null | "forbidden">;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid federation settings or claims");
}
function identifier(value: unknown): string {
  check(typeof value === "string" && /^[!-~]{1,255}$/.test(value));
  return value;
}
function uuid(value: unknown) {
  const id = identifier(value).toLowerCase();
  check(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) && !/^0{8}-0000-0000-0000-0{12}$/.test(id));
  return id;
}
export function secure(value: unknown) {
  check(typeof value === "string" && /^https:\/\/[^/?#@\s\\]+(?:\/[^?#\s\\]*)?$/.test(value));
  return new URL(value);
}

export const readOnlyScopes: readonly string[] = ["read", "connect"];

function organizationTenants(value?: string) {
  const ids = value?.split(",").map(uuid);
  check(ids && !ids.includes("9188040d-6c67-4c5b-b112-36a304b66dad"));
  return new Set(ids);
}

export function mailboxTenants(env: Pick<AuthEnv, "RESTRICT_M365_MAILBOX_TENANTS" | "MICROSOFT_TENANTS">) {
  if (env.RESTRICT_M365_MAILBOX_TENANTS !== "true") return undefined;
  return organizationTenants(env.MICROSOFT_TENANTS);
}

export function federation(env: AuthEnv) {
  const restricted = mailboxTenants(env);
  const fields = schema.parse(env);
  if (fields.AUTH_MODE !== "public") {
    check(Object.entries(fields).every(([k,v]) => !v || (restricted && k === "MICROSOFT_TENANTS") || ["AUTH_MODE","SQL_BEARER_ENABLED","QUOTA_PER_MINUTE","PREAUTH_PER_MINUTE","SIGNUP_PER_MINUTE"].includes(k) || (k === "SIGNUP_ENABLED" && v === "false")));
    check(fields.SQL_BEARER_ENABLED !== "false");
    return;
  }
  const issuer = fields.OIDC_ISSUER;
  check(issuer && secure(issuer));
  const origin = secure(env.PUBLIC_URL).origin;
  check(/^https:\/\/[^/?#@\s\\]+\/?$/.test(env.PUBLIC_URL));
  const providers = fields.OIDC_PROVIDERS?.split(",");
  check(providers && providers.every(p => p === "google" || p === "microsoft"));
  const domains = fields.GOOGLE_ELIGIBILITY?.toLowerCase().split(",");
  const tenants = providers.includes("microsoft")
    ? restricted ?? organizationTenants(fields.MICROSOFT_TENANTS)
    : undefined;
  check(providers.includes("google") ? domains && (fields.GOOGLE_ELIGIBILITY === "all" ||
    domains.every(d => d.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d))) : !domains);
  check(tenants || restricted || fields.MICROSOFT_TENANTS === undefined);
  const defaults = ["mailbridge_provider","google_sub","microsoft_tid","microsoft_oid"];
  const names = [fields.CLAIM_PROVIDER,fields.CLAIM_GOOGLE_SUB,fields.CLAIM_MICROSOFT_TID,fields.CLAIM_MICROSOFT_OID]
    .map((n,i) => n ?? defaults[i]!);
  const reserved = "iss sub aud exp iat nbf jti azp nonce auth_time acr amr at_hash c_hash s_hash sid scope scp client_id email email_verified hd tid oid name groups roles preferred_username given_name family_name middle_name nickname profile picture website gender birthdate zoneinfo locale phone_number phone_number_verified address updated_at username permissions entitlements may_act cnf act resource constructor prototype toString".toLowerCase().split(" ");
  check(new Set(names.map(n => n.toLowerCase())).size === 4 && names.every((n,i) =>
    /^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(n) && !reserved.includes(n.toLowerCase()) &&
    (!defaults.includes(n.toLowerCase()) || n === defaults[i])));
  function identity(c: Record<string,unknown>): VerifiedIdentity {
    const subject = identifier(c.sub);
    const [provider,g,t,o] = names.map(n => Object.hasOwn(c,n) ? c[n] : undefined);
    check(c.iss === issuer && typeof provider === "string" && providers!.includes(provider));
    if (provider === "google") {
      check(t === undefined && o === undefined);
      if (fields.GOOGLE_ELIGIBILITY !== "all") check(domains!.includes(identifier(c.hd).toLowerCase()));
      return { issuer: issuer!, subject, provider, googleSub: identifier(g) };
    }
    const tenantId = uuid(t);
    check(g === undefined && tenants?.has(tenantId));
    return { issuer: issuer!, subject, provider: "microsoft", tenantId, objectId: uuid(o) };
  }
  return { issuer, origin, resource: origin + "/mcp", identity };
}

export function authentication(env: AuthEnv, store: Pick<Store,"grantForToken"|"identities">, network = fetch) {
  const policy = federation(env);
  let keys: Promise<ReturnType<typeof createRemoteJWKSet>> | undefined;
  let retry = 0;
  let nextKeyFetch = 0;
  async function discover() {
    check(policy && Date.now() >= retry);
    retry = Date.now() + 30_000;
    const response = await network(policy.issuer.replace(/\/$/,"") + "/.well-known/openid-configuration",
      { redirect:"error", signal: AbortSignal.timeout(5000) });
    check(response.ok);
    const doc = await response.json();
    check(doc.issuer === policy.issuer);
    return createRemoteJWKSet(secure(doc.jwks_uri), {
      [customFetch]: async (url,options) => {
        check(Date.now() >= nextKeyFetch);
        nextKeyFetch = Date.now() + 30_000;
        return network(url,{...options,redirect:"error"});
      }, cooldownDuration: 30_000, cacheMaxAge: 600_000, timeoutDuration: 5000,
    });
  }
  const verify: Authenticate = async token => {
    if (!token.includes(".")) return !policy || env.SQL_BEARER_ENABLED === "true" ? store.grantForToken(token) : null;
    if (!policy) return null;
    let id, grants;
    try {
      const jwks = await (keys ??= discover().catch(e => { keys = undefined; throw e; }));
      const { payload: p, protectedHeader: h } = await jwtVerify(token, jwks, {
        issuer: policy.issuer, audience: policy.resource, algorithms:["RS256","ES256"], typ:"at+jwt",
        requiredClaims:["iat","exp","sub"], clockTolerance:5, maxTokenAge:600,
      });
      check(h.typ === "at+jwt" && identifier(h.kid) && p.aud === policy.resource &&
        Number.isSafeInteger(p.exp) && Number.isSafeInteger(p.iat) && p.exp! > p.iat! && p.exp! - p.iat! <= 600);
      id = policy.identity(p);
      grants = typeof p.scope === "string" ? p.scope.split(" ") : [];
    } catch { return null; }
    const userId = await store.identities.resolve(id);
    return userId ? { userId, scopes: grants } : "forbidden";
  };
  const authenticate: Authenticate = async token => {
    const grant = await verify(token);
    if (!grant || grant === "forbidden" || env.READ_ONLY_MODE !== "true") return grant;
    return { userId: grant.userId, scopes: grant.scopes.filter(s => readOnlyScopes.includes(s)) };
  };
  return { policy, authenticate, challenge: policy ?
    'Bearer resource_metadata="' + policy.origin + '/.well-known/oauth-protected-resource/mcp"' : "Bearer" };
}

export function requiredScopes(body: any): string[] {
  if (body?.method !== "tools/call") return [];
  const args = body.params?.arguments;
  switch (body.params?.name) {
    case "move_message": case "archive_message": case "modify_labels": return ["organize"];
    case "enable_notifications": case "disable_notifications": case "list_notifications": return ["notify","read"];
    case "list_folders": case "list_accounts": case "search_messages": case "get_message": case "get_attachment": return ["read"];
    case "send_draft": return ["send"];
    case "create_draft": return args?.reply_to_message_id !== undefined || args?.forward_message_id !== undefined ||
      (Array.isArray(args?.attachments) && args.attachments.some((a: any) => a?.source_message_id !== undefined))
      ? ["draft","read"] : ["draft"];
    default: return ["unsupported"];
  }
}
