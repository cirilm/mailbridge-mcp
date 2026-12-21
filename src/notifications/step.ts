import { AdapterError } from "../adapters/errors.js";
import type { CleanupJob, NotificationRepository, SyncJob } from "../db/notifications.js";
import type { Account } from "../adapters/types.js";
import type { CredentialProvider, Stepper } from "./types.js";

export function check(signal: AbortSignal) {
  if (signal.aborted) throw new AdapterError("provider_error");
}

/** Resolves with `work`, or fails as soon as `signal` aborts. The abandoned work cannot cause a provider call. */
export async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  check(signal);
  let release = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(new AdapterError("provider_error"));
    signal.addEventListener("abort", stop, { once: true });
    release = () => signal.removeEventListener("abort", stop);
  });
  try { return await Promise.race([work, aborted]); } finally { release(); }
}

export function syncStepper(repository: Pick<NotificationRepository, "recheck">, credentials: CredentialProvider,
  job: SyncJob, signal: AbortSignal): Stepper {
  return {
    async run(work) {
      check(signal);
      const first = await abortable(repository.recheck(job), signal);
      const creds = await abortable(credentials.credentialsFor(job.userId, first), signal);
      // A refresh can take long enough for the owner, consent or mailbox to change.
      const account = await abortable(repository.recheck(job), signal);
      check(signal);
      return work({ account, creds });
    },
  };
}

/** Same discipline for a claimed tombstone. The repository also protects a shared Gmail watch here. */
export async function cleanupStep<T>(repository: Pick<NotificationRepository, "recheckCleanup">, credentials: CredentialProvider,
  job: CleanupJob, signal: AbortSignal, work: (ctx: { account: Account; token: string }) => Promise<T>) {
  check(signal);
  const first = await abortable(repository.recheckCleanup(job), signal);
  const creds = await abortable(credentials.credentialsFor(job.userId, first), signal);
  const account = await abortable(repository.recheckCleanup(job), signal);
  check(signal);
  if (typeof creds.accessToken !== "string" || !creds.accessToken) throw new AdapterError("auth_expired");
  return work({ account, token: creds.accessToken });
}
