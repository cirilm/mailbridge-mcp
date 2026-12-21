/**
 * The polling worker. Each cycle claims bounded batches, syncs every job under its lease and a hard deadline, reconciles
 * push registrations, completes with a page (or `null` on failure), consumes at most one generic alert, removes claimed
 * tombstones and prunes. Nothing here logs. Failures are reported only as fixed event names and error codes.
 */
import { AdapterError } from "../adapters/errors.js";
import type { CleanupJob, NotificationRepository, Page, SyncJob } from "../db/notifications.js";
import type { FetchFn } from "./http.js";
import { DEFAULT_CYCLE_MS, LEASE_MS } from "./limits.js";
import { PushManager, type GoogleSettings, type GraphSettings } from "./push.js";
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
  /** Jobs synced at once. */
  concurrency?: number;
  /** Hard deadline of one job. Must leave room before the two minute lease ends. */
  cycleMs?: number;
  /** Pause between polling passes. */
  tickMs?: number;
  /** Minimum time between prune passes. */
  pruneMs?: number;
}

export interface CycleResult { claimed: number; synced: number; failed: number; cleaned: number; cleanupFailed: number }

const PUSH_MIN_REMAINING_MS = 15_000;
const ALERT_DEADLINE_MS = 10_000;

const codeOf = (e: unknown) => e instanceof AdapterError ? e.code : "error";

async function pool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await work(items[next++]!);
  }));
}

export class NotificationEngine {
  readonly source;
  private readonly push: PushManager;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly cycleMs: number;
  private readonly tickMs: number;
  private readonly pruneMs: number;
  private lastPrune = 0;
  private loop?: { stop: AbortController; done: Promise<void> };

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? Date.now;
    this.concurrency = o.concurrency ?? 4;
    this.cycleMs = o.cycleMs ?? DEFAULT_CYCLE_MS;
    this.tickMs = o.tickMs ?? 5000;
    this.pruneMs = o.pruneMs ?? 10 * 60_000;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 16 ||
        !Number.isInteger(this.cycleMs) || this.cycleMs < 1000 || this.cycleMs > LEASE_MS - 20_000 ||
        !Number.isInteger(this.tickMs) || this.tickMs < 100 || !Number.isInteger(this.pruneMs) || this.pruneMs < 1000) {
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

  /** One bounded pass over due syncs and tombstones. `signal` cancels it: leases then simply expire. */
  async runOnce(signal?: AbortSignal): Promise<CycleResult> {
    const result: CycleResult = { claimed: 0, synced: 0, failed: 0, cleaned: 0, cleanupFailed: 0 };
    const jobs = await this.o.repository.claim();
    result.claimed = jobs.length;
    await pool(jobs, this.concurrency, job => this.sync(job, signal, result));
    if (!signal?.aborted) {
      const tombstones = await this.o.repository.claimCleanup();
      await pool(tombstones, this.concurrency, job => this.cleanup(job, signal, result));
    }
    await this.prune(signal);
    return result;
  }

  private async sync(job: SyncJob, caller: AbortSignal | undefined, result: CycleResult) {
    const started = this.now();
    const deadline = AbortSignal.timeout(this.cycleMs);
    const cycle = caller ? AbortSignal.any([caller, deadline]) : deadline;
    const provider = job.account.provider;
    let page: Page;
    try {
      if (await this.push.lifecycle(job, cycle)) this.emit({ type: "lifecycle", outcome: "ok", provider });
      page = await this.source.fetch(job, cycle);
      const left = this.cycleMs - (this.now() - started);
      if (this.push.enabledFor(job) && left >= PUSH_MIN_REMAINING_MS) {
        // Soft: polling continues whatever happens here. Reserve time for `complete`.
        const budget = AbortSignal.any([cycle, AbortSignal.timeout(Math.max(1000, left - 5000))]);
        this.emit({ type: "push", outcome: await this.push.reconcile(job, budget), provider });
      }
      if (cycle.aborted) throw new AdapterError("provider_error");
    } catch (e) {
      await this.fail(job, caller, result, provider, e);
      return;
    }
    try {
      await this.o.repository.complete(job, page);
    } catch (e) {
      await this.fail(job, caller, result, provider, e, false);
      return;
    }
    result.synced++;
    this.emit({ type: "sync", outcome: "ok", provider });
    await this.alert(job);
  }

  private async fail(job: SyncJob, caller: AbortSignal | undefined, result: CycleResult, provider: SyncJob["account"]["provider"],
    e: unknown, release = true) {
    result.failed++;
    this.emit({ type: "sync", outcome: "error", provider, code: codeOf(e) });
    // A cancelled cycle (shutdown) is not the mailbox's fault: let the lease expire instead of adding backoff.
    if (release && !caller?.aborted) await this.o.repository.complete(job, null).catch(() => undefined);
  }

  /** After every successful sync, including empty ones. The repository enforces one alert per mailbox per minute. */
  private async alert(job: SyncJob) {
    const send = this.o.alert;
    if (!send) return;
    const owner = { userId: job.userId, accountId: job.accountId };
    let chat: string | undefined;
    try { chat = await this.o.repository.takeAlert(owner); } catch { return; }
    if (!chat) return;
    let outcome: AlertResult = "ok";
    try { outcome = (await send({ ...owner, chat }, AbortSignal.timeout(ALERT_DEADLINE_MS))) ?? "ok"; } catch { outcome = "error"; }
    if (outcome !== "ok" && outcome !== "error" && outcome !== "unknown") outcome = "unknown";
    this.emit({ type: "alert", outcome: outcome === "ok" ? "ok" : "error" });
    await this.o.repository.alertOutcome(owner, outcome).catch(() => undefined);
  }

  private async cleanup(job: CleanupJob, caller: AbortSignal | undefined, result: CycleResult) {
    const deadline = AbortSignal.timeout(this.cycleMs);
    const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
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
    const sleep = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      stop.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    const done = (async () => {
      while (!stop.signal.aborted) {
        let busy = false;
        try { busy = (await this.runOnce(stop.signal)).claimed > 0; }
        catch (e) { this.emit({ type: "loop", outcome: "error", code: codeOf(e) }); }
        await sleep(busy ? Math.min(1000, this.tickMs) : this.tickMs);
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
