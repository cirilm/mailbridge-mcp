/**
 * Google Pub/Sub push verification.
 *
 * The OIDC JWT is verified with jose against Google's pinned JWKS (exact URL, no redirects): issuer `accounts.google.com`
 * or `https://accounts.google.com`, the configured audience, RS256, the configured service account as a VERIFIED email,
 * and the configured subscription in the envelope. Only then is the mailbox address (an untrusted hint) used to wake
 * matching watches. The address and historyId never select cursor state or message IDs.
 */
import { createHash } from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { NotificationRepository } from "../db/notifications.js";
import { MAX_HOOK_BODY_BYTES } from "./limits.js";
import type { HookResponse } from "./types.js";

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const ISSUERS = ["accounts.google.com", "https://accounts.google.com"];

export interface GooglePushSettings {
  /** Exact JWT `aud`. */
  audience: string;
  /** Exact verified `email` claim, a service account address. */
  serviceAccount: string;
  /** Exact `subscription` field of the envelope: `projects/<project>/subscriptions/<name>`. */
  subscription: string;
}

export interface GooglePushRequest {
  /** The raw Authorization header value. */
  authorization?: string | null;
  /** The raw request body. D caps it at the HTTP layer too. */
  body: Buffer | string;
}

export interface GooglePushDeps {
  repository: Pick<NotificationRepository, "wakeGmail">;
  settings: GooglePushSettings;
  /** Replaces the pinned remote JWKS. Tests pass a local key set. */
  jwks?: JWTVerifyGetKey;
  /** Replaces `fetch` for the pinned remote JWKS only. */
  fetchImpl?: typeof fetch;
}

const reply = (status: number, body = ""): HookResponse => ({
  status, body, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Type": "text/plain; charset=utf-8" },
});

/** Google's signing keys. Only this exact URL is ever requested. */
export function pinnedGoogleJwks(fetchImpl: typeof fetch = fetch): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), {
    [customFetch]: async (url, options) => {
      if (url !== GOOGLE_JWKS_URL) throw new Error("Unexpected JWKS URL");
      return fetchImpl(url, { ...options, redirect: "error" });
    },
    cooldownDuration: 30_000, cacheMaxAge: 600_000, timeoutDuration: 5000,
  });
}

function validSettings(s: GooglePushSettings) {
  return /^https:\/\/[^\s@?#]+$/.test(s.audience) && URL.canParse(s.audience) &&
    /^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/.test(s.serviceAccount) &&
    /^projects\/[a-z][a-z0-9-]+\/subscriptions\/[a-zA-Z][\w.~-]+$/.test(s.subscription);
}

export function createGooglePushHandler(deps: GooglePushDeps) {
  if (!validSettings(deps.settings)) throw new Error("Invalid Google Pub/Sub settings");
  const jwks = deps.jwks ?? pinnedGoogleJwks(deps.fetchImpl);
  const { audience, serviceAccount, subscription } = deps.settings;

  async function verified(authorization: string | null | undefined) {
    const match = typeof authorization === "string" && authorization.length <= 8192 ? /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization) : null;
    if (!match) return false;
    try {
      const { payload } = await jwtVerify(match[1]!, jwks, {
        issuer: ISSUERS, audience, algorithms: ["RS256"], clockTolerance: 30, requiredClaims: ["iss", "aud", "exp", "iat"],
      });
      return payload.email_verified === true && typeof payload.email === "string" &&
        payload.email.toLowerCase() === serviceAccount.toLowerCase() &&
        Number.isSafeInteger(payload.exp) && Number.isSafeInteger(payload.iat) && payload.exp! - payload.iat! <= 3660;
    } catch { return false; }
  }

  return async function handle(req: GooglePushRequest): Promise<HookResponse> {
    const raw = typeof req.body === "string" ? Buffer.from(req.body) : req.body;
    if (!Buffer.isBuffer(raw) || raw.length > MAX_HOOK_BODY_BYTES) return reply(413);
    if (!await verified(req.authorization)) return reply(401);
    let envelope: unknown;
    try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { return reply(400); }
    const e = envelope as { subscription?: unknown; message?: { data?: unknown; messageId?: unknown; publishTime?: unknown } } | null;
    if (typeof e !== "object" || e === null || Array.isArray(e)) return reply(400);
    if (e.subscription !== subscription) return reply(403);
    const message = e.message;
    if (typeof message !== "object" || message === null || typeof message.data !== "string" || message.data.length > 4096 ||
        !/^[A-Za-z0-9+/_-]+={0,2}$/.test(message.data)) return reply(204);
    let hint: { emailAddress?: unknown; historyId?: unknown };
    try {
      const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(message.data, "base64")));
      if (typeof value !== "object" || value === null || Array.isArray(value)) return reply(204);
      hint = value;
    } catch { return reply(204); }
    const address = typeof hint.emailAddress === "string" && hint.emailAddress.length <= 320 &&
      /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(hint.emailAddress) ? hint.emailAddress.toLowerCase() : undefined;
    // A malformed hint from our own verified subscription is dropped, not retried forever.
    if (!address) return reply(204);
    const id = typeof message.messageId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(message.messageId) ? "pubsub:" + message.messageId : undefined;
    const hintId = id ?? "digest:" + createHash("sha256").update(JSON.stringify([address, String(hint.historyId ?? ""),
      typeof message.publishTime === "string" ? message.publishTime.slice(0, 64) : ""])).digest("hex");
    try {
      await deps.repository.wakeGmail(address, hintId);
      return reply(204);
    } catch (error) {
      return reply((error as { code?: string }).code === "policy_blocked" ? 404 : 503);
    }
  };
}
