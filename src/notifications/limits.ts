/** Hard bounds shared by the notification engine. Every one is enforced before data reaches the repository. */

/** Opaque message IDs per page and bytes per ID, as stored by `NotificationRepository.complete`. */
export const MAX_PAGE_IDS = 500;
export const MAX_ID_BYTES = 1024;
/** Largest stored cursor in bytes. */
export const MAX_CURSOR_BYTES = 16384;

/** The repository lease is two minutes. A cycle stops well before it so `complete` still holds the lease. */
export const LEASE_MS = 120_000;
export const DEFAULT_CYCLE_MS = 75_000;
/** Longest a sync spends on Graph lifecycle signals. Never more than a third of the cycle, so the fetch and `complete` keep their time. */
export const LIFECYCLE_DEADLINE_MS = 15_000;
/** One provider request, including its body. */
export const REQUEST_DEADLINE_MS = 15_000;
/** Largest provider JSON response accepted by this engine. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Provider requests one sync may make while paging. */
export const MAX_PAGE_REQUESTS = 8;

/** Gmail users.watch lasts seven days. Renew with two days left. */
export const GMAIL_RENEW_BEFORE_MS = 2 * 24 * 3600_000;
/** Graph mail subscriptions last at most 4230 minutes. Ask for slightly less and trust the response. */
export const GRAPH_LIFETIME_MS = 4200 * 60_000;
export const GRAPH_RENEW_BEFORE_MS = 24 * 3600_000;
/** An actual expiry further away than this is not believable for either provider. */
export const MAX_REMOTE_EXPIRY_MS = 8 * 24 * 3600_000;

/** After a failed soft push operation the same mailbox is not retried for this long (in memory only). */
export const PUSH_RETRY_MS = 15 * 60_000;
export const PUSH_RETRY_ENTRIES = 10_000;

/** Messages older than this are never reported as new. Events dedupe for seven days, so repeats stay suppressed. */
export const MAX_NEW_AGE_MS = 6 * 24 * 3600_000;
/**
 * Most opaque ID digests a Graph cursor remembers from the baseline (messages received at or after its reference time).
 * The byte limit of the cursor applies as well. Beyond either, the cursor falls back to a later reference time instead.
 */
export const MAX_BASELINE_DIGESTS = 512;
/** Graph baseline only walks messages received within this window before the first sync. */
export const GRAPH_BASELINE_WINDOW_MS = 10 * 60_000;

/** IMAP UIDs examined per sync, so one SEARCH response stays small. */
export const IMAP_UID_SPAN = 4096;

export const MAX_HOOK_BODY_BYTES = 256 * 1024;
