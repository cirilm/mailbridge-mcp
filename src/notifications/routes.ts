import type { IncomingMessage, ServerResponse } from "node:http";
import { clientIp } from "../client-ip.js";
import type { RedisLike } from "../oauth/types.js";
import { NONCE } from "./graph-hook.js";
import { GOOGLE_PUSH_PATH, GRAPH_WEBHOOK_PATH, MAX_HOOK_BODY_BYTES, type createNotificationService } from "./index.js";

type Hooks = ReturnType<typeof createNotificationService>;

// Match the raw target, never a URL normalized through dot segments or escapes.
export function routeHint(req: IncomingMessage, res: ServerResponse, hooks: Hooks, redis: RedisLike, ipLimit: number, hops?: "0" | "1") {
  const raw = req.url ?? "";
  const google = hooks.google && raw === GOOGLE_PUSH_PATH;
  const graph = hooks.graph && raw.startsWith(GRAPH_WEBHOOK_PATH + "/");
  if (!google && !graph) return false;
  const fail = (status: number) => {
    if (!res.headersSent && !res.destroyed) res.writeHead(status, { Connection: "close" }).end();
  };
  const timer = setTimeout(() => fail(408), 9000).unref();
  const closed = () => res.headersSent || res.destroyed;
  async function handle() {
    const ip = clientIp(req, hops);
    if (!ip || !redis.incrementWindow) return fail(503);
    for (const [key, limit] of [["ip:" + ip, ipLimit], [google ? "google" : "graph", 600]] as const) {
      const n = await redis.incrementWindow("mail-hook:" + key, 60_000);
      if (closed()) return;
      if (!Number.isSafeInteger(n) || n < 1) return fail(503);
      if (n > limit) return fail(429);
    }
    if (req.method !== "POST") return fail(405);
    const nonce = raw.slice(GRAPH_WEBHOOK_PATH.length + 1).split("?")[0]!;
    let validationToken: string | undefined;
    if (graph) {
      if (!NONCE.test(nonce)) return fail(404);
      if (raw.includes("?")) {
        const query = raw.slice(raw.indexOf("?") + 1);
        if (!/^validationToken=[^&#?]+$/.test(query)) return fail(400);
        try { validationToken = decodeURIComponent(query.slice("validationToken=".length).replace(/\+/g, " ")); }
        catch { return fail(400); }
      }
    }
    if (Number(req.headers["content-length"]) > MAX_HOOK_BODY_BYTES) return fail(413);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (closed()) return;
      size += chunk.length;
      if (size > MAX_HOOK_BODY_BYTES) return fail(413);
      chunks.push(chunk);
    }
    if (closed()) return;
    const body = Buffer.concat(chunks);
    const reply = google
      ? await hooks.google!({ authorization: req.headers.authorization, body })
      : await hooks.graph!({ method: req.method, nonce, validationToken, body, contentType: req.headers["content-type"] });
    if (!closed()) res.writeHead(reply.status, reply.headers).end(reply.body);
  }
  void handle().catch(() => fail(503)).finally(() => clearTimeout(timer));
  return true;
}
