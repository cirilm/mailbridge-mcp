/**
 * Notification engine integration API (see docs for D).
 *
 *   const service = createNotificationService({ repository, credentials, ... });
 *   service.engine.start();                 // polling, cleanup, prune. `await service.engine.stop()` on shutdown.
 *   service.google?.(req)                   // POST route for Pub/Sub push
 *   service.graph?.(req)                    // POST route for `${GRAPH_WEBHOOK_PATH}/:nonce`
 *
 * `repository` must be the real `NotificationStore`, constructed with the same flags the routes use.
 */
import type { NotificationRepository } from "../db/notifications.js";
import { NotificationEngine, type EngineOptions } from "./engine.js";
import { createGooglePushHandler, type GooglePushSettings } from "./google-push.js";
import { createGraphHookHandler } from "./graph-hook.js";
import type { GoogleSettings } from "./push.js";
import type { JWTVerifyGetKey } from "jose";

export * from "./types.js";
export { NotificationEngine, type AlertCallback, type AlertResult, type AlertTarget, type CycleResult, type EngineOptions } from "./engine.js";
export { createNotificationSource, type SourceDeps } from "./source.js";
export { createGooglePushHandler, pinnedGoogleJwks, GOOGLE_JWKS_URL, type GooglePushRequest, type GooglePushSettings } from "./google-push.js";
export { createGraphHookHandler, type GraphHookRequest } from "./graph-hook.js";
export { GRAPH_RESOURCE } from "./graph.js";
export { storedTenant, type TenantResolver } from "./tenant.js";
export type { GoogleSettings, GraphSettings } from "./push.js";
export type { ImapTransport } from "./imap.js";
export { MAX_HOOK_BODY_BYTES } from "./limits.js";

/** Suggested route paths. The Graph route takes the random nonce as its last segment. */
export const GOOGLE_PUSH_PATH = "/webhooks/google";
export const GRAPH_WEBHOOK_PATH = "/webhooks/microsoft";

export interface ServiceOptions extends Omit<EngineOptions, "google"> {
  /** Watch creation (topic) and push verification (everything else). Omit when GOOGLE_PUBSUB_ENABLED is not "true". */
  google?: GoogleSettings & GooglePushSettings;
  /** Replaces the pinned Google key set. Tests only. */
  googleJwks?: JWTVerifyGetKey;
  repository: NotificationRepository;
}

export function createNotificationService(o: ServiceOptions) {
  const { google, googleJwks, ...engine } = o;
  return {
    engine: new NotificationEngine({ ...engine, google: google && { topic: google.topic } }),
    google: google && createGooglePushHandler({ repository: o.repository, settings: google, jwks: googleJwks }),
    graph: o.graph && createGraphHookHandler({ repository: o.repository }),
  };
}
