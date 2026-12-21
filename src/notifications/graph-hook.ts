/**
 * Microsoft Graph webhook handling.
 *
 * Validation: a request with `validationToken` is answered only while the URL nonce matches a PENDING subscription
 * (`pendingGraph`), as bounded `text/plain` with `nosniff`. Notifications and lifecycle signals: every item is checked
 * for shape and bounds, mapped to the registered resource (never the payload's resource), and given to `wakeGraph`
 * which compares tenant, subscription and the client state in constant time. Nothing in a payload is mail data: no rich
 * data is requested or read, and no payload value becomes a cursor or message ID.
 */
import { createHash } from "node:crypto";
import type { Lifecycle, NotificationRepository } from "../db/notifications.js";
import { GRAPH_RESOURCE, validSubscriptionId } from "./graph.js";
import { MAX_HOOK_BODY_BYTES } from "./limits.js";
import type { HookResponse } from "./types.js";

export const NONCE = /^[A-Za-z0-9_-]{32,128}$/;
const TENANT = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const EVENTS: readonly Lifecycle[] = ["reauthorizationRequired", "subscriptionRemoved", "missed"];
const MAX_ITEMS = 1000;
const MAX_DISTINCT = 20;
const MAX_TOKEN_CHARS = 2048;
/** Repository calls per request. Each is one short transaction. Anything beyond is left to polling. */
const MAX_WAKES = 32;

export interface GraphHookRequest {
  method: string;
  /** The last path segment of the webhook URL, as received. */
  nonce: string;
  /** The decoded `validationToken` query parameter, `null` or absent when there is none. */
  validationToken?: string | null;
  contentType?: string | null;
  body?: Buffer | string;
}

export interface GraphHookDeps {
  repository: Pick<NotificationRepository, "pendingGraph" | "wakeGraph">;
}

const reply = (status: number, body = "", type = "text/plain; charset=utf-8"): HookResponse => ({
  status, body, headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
});

const text = (v: unknown) => typeof v === "string" && v.length <= 1024 ? v : "";

export function createGraphHookHandler(deps: GraphHookDeps) {
  return async function handle(req: GraphHookRequest): Promise<HookResponse> {
    if (req.method !== "POST") return reply(405);
    if (typeof req.nonce !== "string" || !NONCE.test(req.nonce)) return reply(404);

    if (req.validationToken !== undefined && req.validationToken !== null) {
      const token = req.validationToken;
      if (typeof token !== "string" || !token.length || token.length > MAX_TOKEN_CHARS || /[\u0000-\u001f\u007f]/.test(token)) return reply(400);
      try {
        if (!await deps.repository.pendingGraph(req.nonce)) return reply(404);
      } catch { return reply(404); }
      return reply(200, token);
    }

    const raw = typeof req.body === "string" ? Buffer.from(req.body) : req.body;
    if (!Buffer.isBuffer(raw)) return reply(400);
    if (raw.length > MAX_HOOK_BODY_BYTES) return reply(413);
    if (!/^application\/json\s*(;|$)/i.test(req.contentType ?? "")) return reply(415);
    let payload: unknown;
    try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)); } catch { return reply(400); }
    const items = typeof payload === "object" && payload !== null ? (payload as { value?: unknown }).value : undefined;
    if (!Array.isArray(items) || items.length > MAX_ITEMS) return reply(400);

    // Every distinct notification has its own hint, a digest of that notification alone. A retry is therefore suppressed
    // whatever else the delivery contains or in what order, and a new item is never hidden by an old one. Notifications are
    // grouped by (subscription, tenant, state, event) and at most MAX_WAKES hints are given to the repository per request,
    // taken round robin over the groups in a fixed order. Polling covers the rest.
    const work = new Map<string, { tenant: string; subscriptionId: string; clientState: string; event?: Lifecycle; hints: Set<string> }>();
    for (const item of items) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
      const n = item as Record<string, unknown>;
      const tenant = typeof n.tenantId === "string" ? n.tenantId.toLowerCase() : "";
      if (!TENANT.test(tenant) || tenant === "00000000-0000-0000-0000-000000000000" || !validSubscriptionId(n.subscriptionId) ||
          typeof n.clientState !== "string" || n.clientState.length < 32 || n.clientState.length > 512) continue;
      let event: Lifecycle | undefined;
      if (n.lifecycleEvent !== undefined) {
        event = EVENTS.find(e => e === n.lifecycleEvent);
        if (!event) continue;
      } else if (n.changeType !== "created") continue;
      const data = typeof n.resourceData === "object" && n.resourceData !== null ? (n.resourceData as Record<string, unknown>).id : undefined;
      // Hints only suppress repeats. They never select cursor state or message IDs.
      const digest = createHash("sha256").update(JSON.stringify([n.subscriptionId, event ?? "created", text(n.resource), text(data),
        text(n.subscriptionExpirationDateTime)])).digest("hex");
      const key = JSON.stringify([n.subscriptionId, tenant, n.clientState, event ?? null]);
      const group = work.get(key) ?? { tenant, subscriptionId: n.subscriptionId, clientState: n.clientState, event, hints: new Set<string>() };
      group.hints.add("graph:" + digest);
      work.set(key, group);
      if (work.size > MAX_DISTINCT) return reply(400);
    }

    try {
      const groups = [...work].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, w]) => ({ w, hints: [...w.hints].sort() }));
      let budget = MAX_WAKES;
      for (let i = 0; budget > 0; i++) {
        let more = false;
        for (const { w, hints } of groups) {
          const hint = hints[i];
          if (hint === undefined) continue;
          more = true;
          if (budget <= 0) break;
          budget--;
          await deps.repository.wakeGraph({ tenant: w.tenant, resource: GRAPH_RESOURCE, subscriptionId: w.subscriptionId,
            clientState: w.clientState }, hint, w.event);
        }
        if (!more) break;
      }
    } catch (error) {
      return reply((error as { code?: string }).code === "policy_blocked" ? 404 : 503);
    }
    return reply(202);
  };
}
