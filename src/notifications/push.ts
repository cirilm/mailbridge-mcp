/**
 * Push subscription lifecycle: Gmail watch, Graph subscriptions, Graph lifecycle signals and tombstone cleanup.
 *
 * Polling is always the safety net, so reconciliation of a healthy mailbox is soft: a failure is remembered in memory for
 * a while and never blocks a sync. Lifecycle signals are hard: they are acknowledged only by a successful sync, so any
 * failure here fails the cycle and the signals stay pending for retry. Every remote step rechecks first.
 */
import { randomBytes } from "node:crypto";
import { AdapterError } from "../adapters/errors.js";
import type { CleanupJob, NotificationRepository, SyncJob } from "../db/notifications.js";
import { gmailStop, gmailWatch } from "./gmail.js";
import {
  createSubscription, deleteSubscription, GRAPH_RESOURCE, reauthorizeSubscription, readSubscription, renewSubscription,
  validSubscriptionId, type GraphContext,
} from "./graph.js";
import type { FetchFn } from "./http.js";
import { GMAIL_RENEW_BEFORE_MS, GRAPH_RENEW_BEFORE_MS, PUSH_RETRY_ENTRIES, PUSH_RETRY_MS } from "./limits.js";
import { abortable, cleanupStep, syncStepper } from "./step.js";
import type { TenantResolver } from "./tenant.js";
import type { CredentialProvider } from "./types.js";

export interface GoogleSettings {
  /** `projects/<project>/topics/<topic>` */
  topic: string;
}
export interface GraphSettings {
  /** HTTPS URL without query or fragment. The random per-subscription nonce is appended as the last path segment. */
  notificationBase: string;
  tenants: TenantResolver;
}

export interface PushDeps {
  repository: Pick<NotificationRepository,
    "recheck" | "recheckCleanup" | "watch" | "prepareGraph" | "bindGraph" | "renewGraph">;
  credentials: CredentialProvider;
  google?: GoogleSettings;
  graph?: GraphSettings;
  fetchImpl?: FetchFn;
  now?: () => number;
}

const TOKEN_BYTES = 32;

export function graphBase(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid Microsoft webhook URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || value.length > 400) {
    throw new Error("Invalid Microsoft webhook URL");
  }
  return value.replace(/\/+$/, "");
}

export class PushManager {
  private readonly now: () => number;
  private readonly graphUrl?: string;
  /** Soft failure memory, in process only. Bounded. */
  private readonly retryAt = new Map<string, number>();

  constructor(private readonly deps: PushDeps) {
    this.now = deps.now ?? Date.now;
    if (deps.graph) this.graphUrl = graphBase(deps.graph.notificationBase);
  }

  private blocked(job: SyncJob, kind: string) {
    const key = `${job.userId}\0${job.accountId}\0${kind}`;
    const until = this.retryAt.get(key);
    if (until !== undefined && until > this.now()) return key;
    this.retryAt.delete(key);
    return undefined;
  }

  private remember(job: SyncJob, kind: string) {
    if (this.retryAt.size >= PUSH_RETRY_ENTRIES) {
      for (const [key, until] of this.retryAt) if (until <= this.now()) this.retryAt.delete(key);
      if (this.retryAt.size >= PUSH_RETRY_ENTRIES) this.retryAt.delete(this.retryAt.keys().next().value!);
    }
    this.retryAt.set(`${job.userId}\0${job.accountId}\0${kind}`, this.now() + PUSH_RETRY_MS);
  }

  private ctx(job: SyncJob, signal: AbortSignal): GraphContext {
    return {
      step: syncStepper(this.deps.repository, this.deps.credentials, job, signal), signal,
      fetchImpl: this.deps.fetchImpl, now: this.now,
    };
  }

  /** Whether this job needs any push reconciliation at all. */
  enabledFor(job: SyncJob) {
    return job.account.provider === "gmail" ? !!this.deps.google : job.account.provider === "m365" ? !!this.deps.graph : false;
  }

  /** Soft. Create or renew the watch or subscription when the recorded actual expiry is near. Never touches polling. */
  async reconcile(job: SyncJob, signal: AbortSignal): Promise<"ok" | "skipped" | "error"> {
    if (!this.enabledFor(job)) return "skipped";
    const kind = job.account.provider;
    if (this.blocked(job, kind)) return "skipped";
    try {
      if (job.account.provider === "gmail") {
        const expiresAt = job.push?.provider === "gmail" ? job.push.expires_at.getTime() : 0;
        if (expiresAt - this.now() >= GMAIL_RENEW_BEFORE_MS) return "skipped";
        const expiry = await gmailWatch(this.ctx(job, signal), this.deps.google!.topic, this.now);
        await abortable(this.deps.repository.watch(job, expiry), signal);
        return "ok";
      }
      const push = job.push?.provider === "m365" ? job.push : undefined;
      const left = push ? push.expires_at.getTime() - this.now() : 0;
      if (!push || (left <= 0)) { await this.create(job, signal); return "ok"; }
      if (push.subscription_id === null) return "skipped";
      if (left >= GRAPH_RENEW_BEFORE_MS) return "skipped";
      await this.renew(job, push.subscription_id, signal);
      return "ok";
    } catch {
      this.remember(job, kind);
      return "error";
    }
  }

  /** Hard. Acts on `job.lifecycle` before the page is acknowledged. A failure throws and keeps the signals pending. */
  async lifecycle(job: SyncJob, signal: AbortSignal): Promise<boolean> {
    if (job.account.provider !== "m365" || !this.deps.graph || !job.lifecycle.length) return false;
    const signals = new Set(job.lifecycle);
    let id = job.push?.provider === "m365" ? job.push.subscription_id : null;
    const ctx = this.ctx(job, signal);
    let recreated = false;
    if (signals.has("subscriptionRemoved")) {
      // Unordered signals: look at the real subscription before acting.
      const expiry = id === null ? null : await readSubscription(ctx, id);
      if (id !== null && expiry) await abortable(this.deps.repository.renewGraph(job, id, expiry), signal);
      else { id = await this.create(job, signal); recreated = true; }
    }
    if (signals.has("reauthorizationRequired") && !recreated) {
      if (id !== null && await reauthorizeSubscription(ctx, id)) await this.renew(job, id, signal);
      else await this.create(job, signal);
    }
    // `missed` needs no remote call here: the sync that follows continues from the stored cursor.
    return true;
  }

  private async renew(job: SyncJob, id: string, signal: AbortSignal) {
    const expiry = await renewSubscription(this.ctx(job, signal), id);
    if (!expiry) { await this.create(job, signal); return; }
    await abortable(this.deps.repository.renewGraph(job, id, expiry), signal);
  }

  /** prepareGraph, create (Graph validates the URL during the call), bindGraph with the ACTUAL expiry. */
  private async create(job: SyncJob, signal: AbortSignal): Promise<string> {
    const graph = this.deps.graph!;
    const account = await abortable(this.deps.repository.recheck(job), signal);
    const tenant = (await abortable(graph.tenants(job.userId, account), signal)).toLowerCase();
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(tenant)) throw new AdapterError("policy_blocked");
    // Independent random values, each 43 characters.
    const nonce = randomBytes(TOKEN_BYTES).toString("base64url");
    let state = randomBytes(TOKEN_BYTES).toString("base64url");
    if (state === nonce) state = randomBytes(TOKEN_BYTES).toString("base64url");
    await abortable(this.deps.repository.prepareGraph(job, tenant, GRAPH_RESOURCE, state, nonce), signal);
    const ctx = this.ctx(job, signal);
    const created = await createSubscription(ctx, { notificationUrl: `${this.graphUrl}/${nonce}`, clientState: state });
    try {
      await abortable(this.deps.repository.bindGraph(job,
        { tenant, resource: GRAPH_RESOURCE, subscriptionId: created.id, clientState: state }, created.expiry), signal);
    } catch (e) {
      // Binding lost its lease or the opt-in. Remove the subscription now, but only where a fresh recheck still allows it.
      await this.discard(job, created.id).catch(() => undefined);
      throw e;
    }
    return created.id;
  }

  private async discard(job: SyncJob, id: string) {
    const signal = AbortSignal.timeout(5000);
    await syncStepper(this.deps.repository, this.deps.credentials, job, signal).run(async ({ creds }) =>
      deleteSubscription(creds.accessToken ?? "", id, signal, this.deps.fetchImpl));
  }

  /** Removes the remote object of a claimed tombstone. The caller finishes the claim. */
  async cleanup(job: CleanupJob, signal: AbortSignal) {
    await cleanupStep(this.deps.repository, this.deps.credentials, job, signal, async ({ token }) => {
      if (job.provider === "gmail") return gmailStop(token, signal, this.deps.fetchImpl);
      if (job.provider === "m365" && validSubscriptionId(job.subscription_id)) {
        return deleteSubscription(token, job.subscription_id, signal, this.deps.fetchImpl);
      }
      throw new AdapterError("policy_blocked");
    });
  }
}
