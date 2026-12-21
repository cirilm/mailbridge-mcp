/**
 * HTTP surface of OAuth onboarding. Six fixed routes, matched on the raw path:
 *
 *   POST /oauth/{gmail|m365}/start     bearer auth; JSON in, one-time launch URL out
 *   GET  /oauth/{gmail|m365}/launch    ?ticket=...        sets the binding cookie, 302 to the provider
 *   GET  /oauth/{gmail|m365}/callback  ?code&state[&...]  stores the mailbox, shows a fixed page
 *
 * Every response is `no-store` with `Referrer-Policy: no-referrer`. Query parameters are checked
 * against a fixed allow-list per route (unknown, repeated or oversized ones are rejected), and
 * nothing the client or a provider sent is ever echoed into a response or a log line.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { CALLBACK_DEADLINE_MS, type OAuthOnboarding } from "./onboarding.js";
import { RANDOM_VALUE, writeConsent, type WriteConsent } from "./sessions.js";
import { OAuthError, isOAuthProvider, messageFor, type OAuthFailure, type OAuthProvider } from "./types.js";

export const MAX_START_BODY_BYTES = 4096;
const ROUTE = /^\/oauth\/(gmail|m365)\/(start|launch|callback)$/;
const BINDING_MAX_AGE_S = 600;

export function bindingCookieName(provider: OAuthProvider): string {
  return `__Host-mb_oauth_${provider}`;
}

const ALLOWED_CALLBACK_PARAMS: Readonly<Record<OAuthProvider, ReadonlySet<string>>> = {
  gmail: new Set(["code", "state", "scope", "authuser", "prompt", "hd", "iss", "error", "error_description", "error_uri"]),
  m365: new Set(["code", "state", "session_state", "client_info", "iss", "error", "error_description", "error_uri", "admin_consent"]),
};
const MAX_CODE_CHARS = 2048;
const MAX_OTHER_PARAM_CHARS = 2048;

export interface RouterDeps {
  onboarding: OAuthOnboarding;
  /** The same scoped verifier used by MCP. */
  authenticate: import("../auth.js").Authenticate;
  challenge?: string;
  reserveConnect?: (owner:string) => Promise<boolean>;
  log: { warn(fields: Record<string, unknown>, msg: string): void };
  /** Overall callback deadline (tests lower it). */
  callbackDeadlineMs?: number;
}

const STATUS: Readonly<Record<OAuthFailure, number>> = {
  invalid_request: 400,
  forbidden: 403,
  unauthorized: 401,
  not_configured: 503,
  state_invalid: 400,
  denied: 400,
  provider_error: 502,
  conflict: 409,
  internal: 500,
};

function baseHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...baseHeaders("application/json; charset=utf-8"), ...extra }).end(JSON.stringify(body));
}

function sendPage(res: ServerResponse, status: number, title: string, text: string, cookies: string[] = []): void {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><p>${text}</p></body></html>`;
  const headers: Record<string, string | string[]> = baseHeaders("text/html; charset=utf-8");
  if (cookies.length > 0) headers["Set-Cookie"] = cookies;
  res.writeHead(status, headers).end(html);
}

function failJson(res: ServerResponse, code: OAuthFailure): void {
  sendJson(res, STATUS[code], { error: code, message: messageFor(code) }, code === "unauthorized" ? { "WWW-Authenticate": "Bearer" } : {});
}

function failPage(res: ServerResponse, code: OAuthFailure, cookies: string[] = []): void {
  sendPage(res, STATUS[code], "Mailbox not connected", messageFor(code), cookies);
}

/** Strict query: every name at most once and from `allowed`, every value within its length. Null when invalid. */
function strictQuery(raw: string, allowed: ReadonlySet<string>): Map<string, string> | null {
  const out = new Map<string, string>();
  if (raw.length > 8192) return null;
  for (const [name, value] of new URLSearchParams(raw)) {
    if (!allowed.has(name) || out.has(name)) return null;
    const limit = name === "code" ? MAX_CODE_CHARS : name === "state" ? 43 : MAX_OTHER_PARAM_CHARS;
    if (value.length > limit) return null;
    out.set(name, value);
  }
  return out;
}

/** The binding cookie, or undefined when absent, repeated or malformed. */
function bindingFrom(req: IncomingMessage, provider: OAuthProvider): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string" || header.length > 8192) return undefined;
  const name = bindingCookieName(provider);
  const values: string[] = [];
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) values.push(part.slice(i + 1).trim());
  }
  const only = values.length === 1 ? values[0] : undefined;
  return only !== undefined && RANDOM_VALUE.test(only) ? only : undefined;
}

function bindingCookie(provider: OAuthProvider, value: string, maxAgeS: number): string {
  return `${bindingCookieName(provider)}=${value}; Max-Age=${maxAgeS}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

async function readSmallBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_START_BODY_BYTES) throw new OAuthError("invalid_request");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Parses the start body: empty or `{}` for Gmail; `{"tenant": "<guid>"}` for Microsoft 365. Write consent additionally requires account_id and write_access. */
async function startBody(req: IncomingMessage): Promise<{ tenant?: unknown; consent?: WriteConsent }> {
  const body = await readSmallBody(req);
  if (body.length === 0) return {};
  if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) throw new OAuthError("invalid_request");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new OAuthError("invalid_request");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new OAuthError("invalid_request");
  const keys = Object.keys(parsed);
  if (keys.some((k) => !["tenant", "account_id", "write_access"].includes(k))) throw new OAuthError("invalid_request");
  const data = parsed as Record<string, unknown>;
  if (keys.every((k) => k === "tenant")) return { tenant: data.tenant };
  const consent = writeConsent(data.account_id, data.write_access);
  if (!consent) throw new OAuthError("invalid_request");
  return { tenant: data.tenant, consent };
}

/**
 * Returns false when the path is not one of the OAuth routes (the caller answers 404 itself).
 * Never rejects: every failure becomes a fixed response.
 */
export async function handleOAuthRequest(deps: RouterDeps, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const target = req.url ?? "";
  if (!target.startsWith("/") || target.startsWith("//")) return false;
  const q = target.indexOf("?");
  const path = q === -1 ? target : target.slice(0, q);
  const query = q === -1 ? "" : target.slice(q + 1);
  const m = ROUTE.exec(path);
  if (m === null) return false;
  const provider = m[1];
  const action = m[2];
  if (!isOAuthProvider(provider)) return false;

  const method = action === "start" ? "POST" : "GET";
  if (req.method !== method) {
    sendJson(res, 405, { error: "invalid_request", message: messageFor("invalid_request") }, { Allow: method });
    return true;
  }

  try {
    if (action === "start") await handleStart(deps, provider, req, res);
    else if (action === "launch") await handleLaunch(deps, provider, query, res);
    else await handleCallback(deps, provider, query, req, res);
  } catch (err) {
    const code: OAuthFailure = err instanceof OAuthError ? err.code : "internal";
    deps.log.warn({ route: `${provider}/${action}`, reason: code }, "oauth request failed");
    if (res.headersSent) {
      res.destroy();
    } else if (action === "start") {
      failJson(res, code);
    } else {
      failPage(res, code);
    }
  }
  return true;
}

async function handleStart(deps: RouterDeps, provider: OAuthProvider, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const auth = req.headers.authorization ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const grant = bearer ? await deps.authenticate(bearer) : null;
  if (!grant) {
    if (!deps.challenge || deps.challenge === "Bearer") throw new OAuthError("unauthorized");
    return sendJson(res, 401, { error: "unauthorized" }, { "WWW-Authenticate": deps.challenge });
  }
  if (grant === "forbidden") return sendJson(res, 403, { error: "forbidden" });
  if (!grant.scopes.includes("connect")) return sendJson(res, 403, { error: "insufficient_scope" },
    { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="connect"' });
  const { userId } = grant;
  const body = await startBody(req);
  if (body.consent && !deps.onboarding.allowsWrites()) throw new OAuthError("forbidden");
  if (body.consent?.access === "organize" && !grant.scopes.includes("organize")) return sendJson(res,403,{error:"insufficient_scope"});
  if (deps.reserveConnect && !await deps.reserveConnect(userId)) return sendJson(res,429,{error:"rate_limited"});
  const launchUrl = await deps.onboarding.start(userId, provider, body.tenant, body.consent);
  sendJson(res, 200, { launch_url: launchUrl, expires_in: 120 });
}

async function handleLaunch(deps: RouterDeps, provider: OAuthProvider, query: string, res: ServerResponse): Promise<void> {
  const params = strictQuery(query, new Set(["ticket"]));
  const ticket = params?.get("ticket");
  if (ticket === undefined) throw new OAuthError("invalid_request");
  const { location, binding } = await deps.onboarding.launch(provider, ticket);
  res
    .writeHead(302, {
      ...baseHeaders("text/plain; charset=utf-8"),
      Location: location,
      "Set-Cookie": bindingCookie(provider, binding, BINDING_MAX_AGE_S),
    })
    .end();
}

async function handleCallback(
  deps: RouterDeps,
  provider: OAuthProvider,
  query: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const params = strictQuery(query, ALLOWED_CALLBACK_PARAMS[provider]);
  const state = params?.get("state");
  const code = params?.get("code");
  const providerError = params?.has("error") === true;
  // Exactly one of code and error, and always a state.
  if (params === null || state === undefined || (code !== undefined) === providerError) {
    throw new OAuthError("invalid_request");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.callbackDeadlineMs ?? CALLBACK_DEADLINE_MS);
  const abort = (): void => controller.abort();
  res.once("close", abort);
  try {
    const issuer = params.get("iss");
    const result = await deps.onboarding.callback(
      provider,
      {
        state,
        providerError,
        ...(code === undefined ? {} : { code }),
        ...(issuer === undefined ? {} : { issuer }),
      },
      bindingFrom(req, provider),
      controller.signal,
    );
    const cookies = result.ok || result.clearBinding ? [bindingCookie(provider, "", 0)] : [];
    if (result.ok) {
      sendPage(res, 200, "Mailbox connected", "Mailbox connected. You can close this window.", cookies);
    } else {
      deps.log.warn({ route: `${provider}/callback`, reason: result.code }, "oauth callback failed");
      failPage(res, result.code, cookies);
    }
  } finally {
    clearTimeout(timer);
    res.off("close", abort);
  }
}
