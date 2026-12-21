import type { Account, AdapterCredentials } from "../adapters/types.js";
import type { SyncJob } from "../db/notifications.js";

/** `CredentialService` satisfies this. Each call must return fresh scoped credentials, refreshing when needed. */
export interface CredentialProvider {
  credentialsFor(userId: string, account: Account): Promise<AdapterCredentials>;
}

/** The context of one remote operation. `account` is the instance returned by the repository's last recheck. */
export interface StepContext { account: Account; creds: AdapterCredentials }

/**
 * One remote operation under the job owner: recheck, fresh credentials, recheck again (a refresh can take a while),
 * then the work. A rejected recheck stops everything before any provider is contacted.
 */
export interface Stepper {
  run<T>(work: (ctx: StepContext) => Promise<T>): Promise<T>;
}

export type Provider = SyncJob["account"]["provider"];

/** Safe operational events: fixed names and error codes only, never addresses, IDs, tokens or content. */
export interface EngineEvent {
  type: "sync" | "push" | "lifecycle" | "cleanup" | "alert" | "prune" | "loop";
  outcome: "ok" | "error" | "skipped";
  provider?: Provider;
  code?: string;
}

/** A plain HTTP answer for the route that wires a verifier. Headers are final. D adds nothing to it. */
export interface HookResponse { status: number; headers: Record<string, string>; body: string }
