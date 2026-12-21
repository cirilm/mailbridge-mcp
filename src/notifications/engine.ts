/**
 * The polling worker. Each pass claims only as many jobs as it has free slots (never more than the repository batch),
 * syncs them under their lease and a hard deadline counted from before the claim, handles lifecycle signals under their
 * own short deadline, reconciles push registrations, completes with a page (or `null` on failure), consumes at most one
 * generic alert under a bounded wait, removes claimed tombstones and prunes. A shutdown before an alert is dispatched
 * drops that alert as an error and never sends it. Polling never waits for push: a failing lifecycle call is reported
 * and its signal kept for the next claim while the mailbox is polled as usual. Nothing here logs. Failures are reported
 * only as fixed event names and error codes.
 */
import { AdapterError } from "../adapters/errors.js";
import type { CleanupJob, Lifecycle, NotificationRepository, Page, SyncJob } from "../db/notifications.js";
import type { FetchFn } from "./http.js";
import { DEFAULT_CYCLE_MS, LEASE_MS, LIFECYCLE_DEADLINE_MS } from "./limits.js";
import { PushManager, type GoogleSettings, type GraphSettings } from "./push.js";
import { abortableSleep } from "./sleep.js";
import { createNotificationSource, type SourceDeps } from "./source.js";
import type { ImapTransport } from "./imap.js";
import type { CredentialProvider, EngineEvent } from "./types.js";

/** What an alert callback receives: the owner and the bound chat. Nothing about any message. */
export interface AlertTarget { userId: string; accountId: string; chat: string }
export type AlertResult = "ok" | "error" | "unknown";
/** Send only a generic new-mail notice. Resolve "unknown" when delivery may have happened. A throw counts as "error". */
export type AlertCallback = (target: AlertTarget, signal: AbortSignal) => Promise<AlertResult | void>;

export interface EngineOptions {
  repository: NotificationRepository;
  credentials: CredentialProvider;
  imap?: ImapTransport;
  google?: GoogleSettings;
  graph?: GraphSettings;
  fetchImpl?: FetchFn;
  alert?: AlertCallback;
  onEvent?: (event: EngineEvent) => void;
  now?: () => number;
  /** Jobs synced at once. Also the most one claim asks for, and never more than the repository batch. */
  concurrency?: number;
  /** Hard deadline of one job, counted from before its claim. At most the lease minus twenty seconds. */
  cycleMs?: number;
  /** Pause between polling passes. */
  tickMs?: number;
  /** Minimum time between prune passes. */
  pruneMs?: number;
  /** Longest wait for one alert callback, whether or not it honours its signal. */
  alertMs?: number;
}

export interface CycleResult { claimed: number; synced: number; failed: number; cleaned: number; cleanupFailed: number }

const PUSH_MIN_REMAINING_MS = 15_000;
const ALERT_DEADLINE_MS = 10_000;

const codeOf = (e: unknown) => e instanceof AdapterError ? e.code : "error";

const ABORTED = Symbol("aborted");

export class NotificationEngine {
  readonly source;
  private readonly push: PushManager;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly cycleMs: number;
  private readonly tickMs: number;
  private readonly pruneMs: number;
  private readonly alertMs: number;
  private lastPrune = 0;
  private loop?: { stop: AbortController; done: Promise<void> };

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? Date.now;
    this.concurrency = o.concurrency ?? 4;
    this.cycleMs = o.cycleMs ?? DEFAULT_CYCLE_MS;
    this.tickMs = o.tickMs ?? 5000;
    this.pruneMs = o.pruneMs ?? 10 * 60_000;
    this.alertMs = o.alertMs ?? ALERT_DEADLINE_MS;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 16 ||
        !Number.isInteger(this.cycleMs) || this.cycleMs < 1000 || this.cycleMs > LEASE_MS - 20_000 ||
        !Number.isInteger(this.tickMs) || this.tickMs < 100 || !Number.isInteger(this.pruneMs) || this.pruneMs < 1000 ||
        !Number.isInteger(this.alertMs) || this.alertMs < 100 || this.alertMs > 60_000) {
      throw new Error("Invalid notification engine settings");
    }
    const deps: SourceDeps = { repository: o.repository, credentials: o.credentials, imap: o.imap, fetchImpl: o.fetchImpl, now: this.now };
    this.source = createNotificationSource(deps);
    this.push = new PushManager({ repository: o.repository, credentials: o.credentials, google: o.google, graph: o.graph,
      fetchImpl: o.fetchImpl, now: this.now });
  }

  private emit(event: EngineEvent) {
    try { this.o.onEvent?.(event); } catch { /* A reporting hook must never change engine behaviour. */ }
  }

  /** Jobs one claim may ask for: the free slots, which never exceed the repository's batch. */
  private get slots() {
    const batch = this.o.repository.capacity;
    return Number.isInteger(batch) && batch >= 1 ? Math.min(this.concurrency, batch) : this.concurrency;
  }

  /** Claims `slots` at a time and runs each claimed group to the end before claiming again, so a lease never waits in a queue. */
  private async drain<T>(signal: AbortSignal | undefined, claim: (limit: number) => Promise<T[]>,
    work: (job: T, claimStarted: number) => Promise<void>, claimed: (n: number) => void) {
    const slots = this.slots;
    const batch = this.o.repository.capacity;
    const budget = Number.isInteger(batch) && batch >= 1 ? batch : slots;
    let total = 0;
    while (!signal?.aborted && total < budget) {
      const ask = Math.min(slots, budget - total);
      const claimStarted = this.now();
      const jobs = await claim(ask);
      if (!jobs.length) return;
      total += jobs.length;
      claimed(jobs.length);
      await Promise.all(jobs.map(job => work(job, claimStarted)));
      if (jobs.length < ask) return;
    }
  }

  /** The deadline of a claimed job: `cycleMs` after the moment before its claim started. */
  private deadline(claimStarted: number, caller: AbortSignal | undefined) {
    const own = AbortSignal.timeout(Math.max(0, this.cycleMs - (this.now() - claimStarted)));
    return caller ? AbortSignal.any([caller, own]) : own;
  }

  /** One bounded pass over due syncs and tombstones. `signal` cancels it: leases then simply expire. */
  async runOnce(signal?: AbortSignal): Promise<CycleResult> {
    const result: CycleResult = { claimed: 0, synced: 0, failed: 0, cleaned: 0, cleanupFailed: 0 };
    await this.drain(signal, limit => this.o.repository.claim(limit), (job, at) => this.sync(job, signal, result, at),
      n => { result.claimed += n; });
    await this.drain(signal, limit => this.o.repository.claimCleanup(limit), (job, at) => this.cleanup(job, signal, result, at), () => undefined);
    await this.prune(signal);
    return result;
  }

  private async sync(job: SyncJob, caller: AbortSignal | undefined, result: CycleResult, claimStarted: number) {
    const cycle = this.deadline(claimStarted, caller);
    const provider = job.account.provider;
    let page: Page;
    let retain: Lifecycle[] = [];
    try {
      let current = job;
      let touched = false;
      if (job.lifecycle.length) {
        // Own short deadline, so a slow or failing lifecycle call cannot starve the fetch and `complete`.
        const budget = Math.min(LIFECYCLE_DEADLINE_MS, Math.floor(this.cycleMs / 3));
        const outcome = await this.push.lifecycle(job, AbortSignal.any([cycle, AbortSignal.timeout(budget)]));
        if (outcome.handled) {
          this.emit(outcome.code === undefined ? { type: "lifecycle", outcome: "ok", provider }
            : { type: "lifecycle", outcome: "error", provider, code: outcome.code });
        }
        retain = outcome.retain;
        touched = outcome.touched;
        if (outcome.push) current = { ...job, push: outcome.push };
      }
      page = await this.source.fetch(job, cycle);
      const left = this.cycleMs - (this.now() - claimStarted);
      if (this.push.enabledFor(job) && !touched && left >= PUSH_MIN_REMAINING_MS) {
        // Soft: polling continues whatever happens here. Reserve time for `complete`.
        const budget = AbortSignal.any([cycle, AbortSignal.timeout(Math.max(1000, left - 5000))]);
        this.emit({ type: "push", outcome: await this.push.reconcile(current, budget), provider });
      }
      if (cycle.aborted) throw new AdapterError("provider_error");
    } catch (e) {
      await this.fail(job, caller, result, provider, e);
      return;
    }
    try {
      await this.o.repository.complete(job, page, retain.length ? retain : undefined);
    } catch (e) {
      // The same lease may still be ours: record the failure and its backoff, best effort.
      await this.fail(job, caller, result, provider, e);
      return;
    }
    result.synced++;
    this.emit({ type: "sync", outcome: "ok", provider });
    await this.alert(job, caller);
  }

  private async fail(job: SyncJob, caller: AbortSignal | undefined, result: CycleResult, provider: SyncJob["account"]["provider"],
    e: unknown) {
    result.failed++;
    this.emit({ type: "sync", outcome: "error", provider, code: codeOf(e) });
    // A cancelled cycle (shutdown) is not the mailbox's fault: let the lease expire instead of adding backoff.
    if (!caller?.aborted) await this.o.repository.complete(job, null).catch(() => undefined);
  }

  /**
   * After every successful sync, including empty ones. The repository enforces one alert per mailbox per minute and
   * consumes it before dispatch, so it is never retried. Cancellation is checked after the claim and again inside the
   * scheduled callback immediately before `send`: shutdown (or the deadline) in either place means nothing was dispatched,
   * which is recorded as "error" (a definite non-delivery, the claimed alert is dropped, never retried). Only an abort
   * after `send` started records "unknown", because delivery may have happened. The wait is bounded by the deadline and by
   * shutdown even when the callback ignores its signal.
   */
  private async alert(job: SyncJob, caller: AbortSignal | undefined) {
    const send = this.o.alert;
    if (!send || caller?.aborted) return;
    const owner = { userId: job.userId, accountId: job.accountId };
    let chat: string | undefined;
    try { chat = await this.o.repository.takeAlert(owner); } catch { return; }
    if (!chat) return;
    const finish = async (outcome: AlertResult) => {
      this.emit({ type: "alert", outcome: outcome === "ok" ? "ok" : "error" });
      await this.o.repository.alertOutcome(owner, outcome).catch(() => undefined);
    };
    // Shutdown while the alert was being claimed: the claim consumed it, so it is dropped, and nothing is sent.
    if (caller?.aborted) { await finish("error"); return; }
    const own = AbortSignal.timeout(this.alertMs);
    const signal = caller ? AbortSignal.any([caller, own]) : own;
    let release = () => {};
    const aborted = new Promise<typeof ABORTED>(resolve => {
      if (signal.aborted) { resolve(ABORTED); return; }
      const stop = () => resolve(ABORTED);
      signal.addEventListener("abort", stop, { once: true });
      release = () => signal.removeEventListener("abort", stop);
    });
    let dispatched = false;
    let outcome: AlertResult;
    try {
      const call = Promise.resolve().then(() => {
        // The last point before dispatch. An abort between the claim and here must not send.
        if (signal.aborted) throw new Error("not dispatched");
        dispatched = true;
        return send({ ...owner, chat }, signal);
      });
      call.catch(() => undefined); // A late failure of an abandoned call must not surface.
      const value = await Promise.race([call, aborted]);
      outcome = value === ABORTED ? (dispatched ? "unknown" : "error") : value ?? "ok";
    } catch { outcome = "error"; } finally { release(); }
    if (outcome !== "ok" && outcome !== "error" && outcome !== "unknown") outcome = "unknown";
    await finish(outcome);
  }

  private async cleanup(job: CleanupJob, caller: AbortSignal | undefined, result: CycleResult, claimStarted: number) {
    const signal = this.deadline(claimStarted, caller);
    try {
      await this.push.cleanup(job, signal);
      await this.o.repository.finishCleanup(job, true);
      result.cleaned++;
      this.emit({ type: "cleanup", outcome: "ok" });
    } catch (e) {
      result.cleanupFailed++;
      this.emit({ type: "cleanup", outcome: "error", code: codeOf(e) });
      if (!caller?.aborted) await this.o.repository.finishCleanup(job, false).catch(() => undefined);
    }
  }

  private async prune(signal?: AbortSignal) {
    if (signal?.aborted || this.now() - this.lastPrune < this.pruneMs) return;
    this.lastPrune = this.now();
    try { await this.o.repository.prune(); this.emit({ type: "prune", outcome: "ok" }); }
    catch (e) { this.emit({ type: "prune", outcome: "error", code: codeOf(e) }); }
  }

  /** Starts the polling loop. Idempotent. */
  start() {
    if (this.loop) return;
    const stop = new AbortController();
    const done = (async () => {
      while (!stop.signal.aborted) {
        let busy = false;
        try { busy = (await this.runOnce(stop.signal)).claimed > 0; }
        catch (e) { this.emit({ type: "loop", outcome: "error", code: codeOf(e) }); }
        await abortableSleep(busy ? Math.min(1000, this.tickMs) : this.tickMs, stop.signal);
      }
    })();
    this.loop = { stop, done };
  }

  /** Stops the loop and waits for the running pass. Unfinished jobs keep their leases until they expire. */
  async stop() {
    const loop = this.loop;
    this.loop = undefined;
    loop?.stop.abort();
    await loop?.done;
  }
}
