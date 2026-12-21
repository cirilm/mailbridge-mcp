import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Telegram sends the secret it was given when the webhook was set, in this header. */
export const SECRET_HEADER = "x-telegram-bot-api-secret-token";
/** Telegram allows 1 to 256 of A-Z a-z 0-9 _ -. Require enough length to be unguessable. */
export const WEBHOOK_SECRET = /^[A-Za-z0-9_-]{32,256}$/;

export const MAX_UPDATE_BYTES = 65_536;
export const DEFAULT_BODY_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_IN_FLIGHT = 16;

export interface WebhookOptions {
  /** The secret token registered with the webhook (set by whoever installs it; never by this module). */
  secret: string;
  handleUpdate(update: unknown): Promise<void>;
  log: { warn(fields: Record<string, unknown>, msg: string): void };
  maxBodyBytes?: number;
  bodyTimeoutMs?: number;
  maxInFlight?: number;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function respond(res: ServerResponse, status: number, extra: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve) => {
    res
      .writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        ...extra,
      })
      .end(status === 200 ? "{}" : JSON.stringify({ error: status }), () => resolve());
  });
}

type Body = Buffer | "too_large" | "timeout" | "aborted";

function readBody(req: IncomingMessage, max: number, timeoutMs: number): Promise<Body> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: Body): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onAbort);
      req.off("close", onAbort);
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buf.length;
      if (size > max) finish("too_large");
      else chunks.push(buf);
    };
    const onEnd = (): void => finish(Buffer.concat(chunks));
    const onAbort = (): void => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onAbort);
    req.on("close", onAbort);
  });
}

/**
 * A bounded Telegram webhook endpoint. Mount it on a path of the caller's choosing; this module does not route,
 * install the webhook or poll. The secret header is checked first, in constant time, before any body is read.
 * Then: POST with JSON only, a hard body limit and read deadline, and a cap on concurrent updates. Once an
 * update passes those checks the answer is always 200, because Telegram redelivers on errors and every handler
 * action is idempotent; failures are answered to the user in the chat instead.
 */
export function createWebhookHandler(options: WebhookOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  if (!WEBHOOK_SECRET.test(options.secret)) {
    throw new Error("The Telegram webhook secret must be 32 to 256 characters of A-Z a-z 0-9 _ -.");
  }
  const expected = digest(options.secret);
  const maxBytes = options.maxBodyBytes ?? MAX_UPDATE_BYTES;
  const bodyTimeout = options.bodyTimeoutMs ?? DEFAULT_BODY_TIMEOUT_MS;
  const maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
  let inFlight = 0;

  return async function webhook(req, res) {
    if (req.method !== "POST") {
      await respond(res, 405, { Allow: "POST" });
      return;
    }
    const presented = req.headers[SECRET_HEADER];
    if (typeof presented !== "string" || !timingSafeEqual(digest(presented), expected)) {
      await respond(res, 401);
      return;
    }
    const type = req.headers["content-type"];
    if (typeof type !== "string" || !/^application\/json\s*(;|$)/i.test(type)) {
      await respond(res, 415);
      return;
    }
    const declared = req.headers["content-length"];
    if (typeof declared === "string" && Number(declared) > maxBytes) {
      await respond(res, 413, { Connection: "close" });
      req.destroy();
      return;
    }
    if (inFlight >= maxInFlight) {
      await respond(res, 503, { "Retry-After": "5" });
      return;
    }

    inFlight += 1;
    try {
      const body = await readBody(req, maxBytes, bodyTimeout);
      if (body === "aborted") return;
      if (body === "too_large" || body === "timeout") {
        await respond(res, body === "too_large" ? 413 : 408, { Connection: "close" });
        req.destroy();
        return;
      }
      let update: unknown;
      try {
        update = JSON.parse(body.toString("utf8"));
      } catch {
        await respond(res, 400);
        return;
      }
      try {
        await options.handleUpdate(update);
      } catch {
        options.log.warn({}, "telegram update handler failed");
      }
      await respond(res, 200);
    } finally {
      inFlight -= 1;
    }
  };
}
