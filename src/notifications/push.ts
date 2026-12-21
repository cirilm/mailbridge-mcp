/**
 * Push subscription lifecycle: Gmail watch, Graph subscriptions, Graph lifecycle signals and tombstone cleanup.
 *
 * Polling is always the safety net, so nothing here may block a sync. Reconciliation of a healthy mailbox is soft: a
 * failure is remembered in memory for a while. Lifecycle signals are handled first under their own short deadline. A signal
 * that fails for a transient reason is reported back to the caller, which polls anyway and asks the repository to keep just
 * that signal (and every signal not yet attempted) pending; a signal that fails permanently is dropped, and the soft
 * reconciliation repairs the registration when it nears expiry. The first failure ends the lifecycle step, so a later
 * signal is never attempted in the same cycle and is never dropped on account of an earlier one. Every remote step rechecks first.
 */
import { randomBytes } from "node:crypto";
import { AdapterError } from "../adapters/errors.js";
import type { CleanupJob, Lifecycle, NotificationRepository, Subscription, SyncJob } from "../db/notifications.js";
import { gmailStop, gmailWatch } from "./gmail.js";
import {
  createSubscription, deleteSubscription, GRAPH_RESOURCE, readSubscription, renewSubscription,
  validSubscriptionId, type GraphContext,
} from "./graph.js";
import { ProviderStatusError, type FetchFn } from "./http.js";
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
const KNOWN: readonly Lifecycle[] = ["reauthorizationRequired", "subscriptionRemoved", "missed"];
const PERMANENT_CODES = new Set(["policy_blocked", "insufficient_scope", "not_implemented", "too_large"]);
const TRANSIENT_STATUS = new Set([401, 408, 425, 429]);

/**
 * Whether a failure cannot be fixed by trying the same thing again: a refused request (400, 403, 409, ...), a policy or
 * scope refusal, an unusable tenant. Timeouts, aborts, throttling, 5xx and rejected credentials are transient.
 */
export function permanentFailure(e: unknown): boolean {
  if (e instanceof ProviderStatusError) return e.status >= 400 && e.status < 500 && !TRANSIENT_STATUS.has(e.status);
  return e instanceof AdapterError && PERMANENT_CODES.has(e.code);
}

/** What the caller needs to know after the lifecycle step. It never throws, so polling always goes on. */
export interface LifecycleOutcome {
  /** At least one known signal was present. */
  handled: boolean;
  /** Signals that failed transiently. The caller passes them to `complete` so they are tried again. */
  retain: Lifecycle[];
  /** The safe code of the first failure. */
  code?: string;
  /** The subscription was changed (or a change failed) this cycle: the soft reconcile must not repeat it. */
  touched: boolean;
  /** The registration as it is now, when this step learned it. Otherwise the claimed snapshot is still current. */
  push?: Subscription;
}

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

  /**
   * Acts on `job.lifecycle` before the page is acknowledged. Reauthorization and renewal are one PATCH, never combined
   * with `POST .../reauthorize`. A missing subscription (404) is recreated once. The signals are unordered, so the real
   * subscription is read before it is trusted. Failures are returned, not thrown.
   */
  async lifecycle(job: SyncJob, signal: AbortSignal): Promise<LifecycleOutcome> {
    const signals = new Set(job.lifecycle.filter(e => KNOWN.includes(e)));
    const out: LifecycleOutcome = { handled: false, retain: [], touched: false };
    if (job.account.provider !== "m365" || !this.deps.graph || !signals.size) return out;
    out.handled = true;
    // `missed` needs no remote call: the sync that follows continues from the stored cursor.
    const pending = new Set(signals);
    pending.delete("missed");
    let state: Subscription | undefined = job.push?.provider === "m365" ? job.push : undefined;
    let id = state?.subscription_id ?? null;
    const ctx = this.ctx(job, signal);
    // The signal being attempted right now. Signals are handled in a fixed order and the first failure stops the cycle, so
    // everything after `current` was never attempted.
    let current: Lifecycle | undefined;
    const adopt = (subscription: string, expiry: Date, tenant?: string) => {
      state = { provider: "m365", subscription_id: subscription, tenant: tenant ?? state?.tenant ?? null,
        resource: GRAPH_RESOURCE, expires_at: expiry };
      out.push = state;
      id = subscription;
    };
    try {
      let recreated = false;
      if (signals.has("subscriptionRemoved")) {
        current = "subscriptionRemoved";
        const expiry = id === null ? null : await readSubscription(ctx, id);
        if (id !== null && expiry) {
          await abortable(this.deps.repository.renewGraph(job, id, expiry), signal);
          adopt(id, expiry);
        } else {
          out.touched = true;
          const created = await this.create(job, signal);
          adopt(created.id, created.expiry, created.tenant);
          recreated = true;
        }
        pending.delete("subscriptionRemoved");
        current = undefined;
      }
      if (signals.has("reauthorizationRequired")) {
        current = "reauthorizationRequired";
        if (!recreated) {
          out.touched = true;
          const renewed = await this.renew(job, id, signal);
          adopt(renewed.id, renewed.expiry, renewed.tenant);
        }
        pending.delete("reauthorizationRequired");
        current = undefined;
      }
    } catch (e) {
      out.touched = true;
      out.code = e instanceof AdapterError ? e.code : "error";
      // A permanent failure drops only the signal that was attempted. A transient one keeps it too. Signals that were not
      // reached stay pending either way: a refusal of one says nothing about the next.
      if (current !== undefined && permanentFailure(e)) pending.delete(current);
      out.retain = [...pending];
    }
    return out;
  }

  /** One PATCH of the expiry. A subscription that is gone is created again, once. */
  private async renew(job: SyncJob, id: string | null, signal: AbortSignal) {
    const expiry = id === null ? null : await renewSubscription(this.ctx(job, signal), id);
    if (id === null || !expiry) return this.create(job, signal);
    await abortable(this.deps.repository.renewGraph(job, id, expiry), signal);
    return { id, expiry, tenant: undefined };
  }

  /** prepareGraph, create (Graph validates the URL during the call), bindGraph with the ACTUAL expiry. */
  private async create(job: SyncJob, signal: AbortSignal): Promise<{ id: string; expiry: Date; tenant: string }> {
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
    return { id: created.id, expiry: created.expiry, tenant };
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
