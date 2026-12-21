import { AdapterError } from "../adapters/errors.js";
import type { NotificationRepository, NotificationSource } from "../db/notifications.js";
import { decodeCursor } from "./cursor.js";
import { gmailFetch } from "./gmail.js";
import { graphFetch } from "./graph.js";
import { imapFetch, type ImapTransport } from "./imap.js";
import { syncStepper } from "./step.js";
import type { CredentialProvider } from "./types.js";
import type { FetchFn } from "./http.js";

export interface SourceDeps {
  repository: Pick<NotificationRepository, "recheck">;
  credentials: CredentialProvider;
  /** Transport injection for the pinned IMAP client. Production leaves it empty. */
  imap?: ImapTransport;
  fetchImpl?: FetchFn;
  now?: () => number;
}

/**
 * `NotificationSource` over Gmail history, Graph delta and IMAP UIDNEXT. Every remote operation rechecks the lease and
 * owner before and after fresh credentials. A foreign or corrupt cursor is a reset, handled as a silent baseline.
 */
export function createNotificationSource(deps: SourceDeps): NotificationSource {
  const now = deps.now ?? Date.now;
  return {
    async fetch(job, signal) {
      const step = syncStepper(deps.repository, deps.credentials, job, signal);
      const ctx = { step, signal, fetchImpl: deps.fetchImpl, now };
      switch (job.account.provider) {
        case "gmail": return gmailFetch(ctx, decodeCursor(job.cursor, "gmail"));
        case "m365": return graphFetch(ctx, decodeCursor(job.cursor, "m365"));
        case "imap": return imapFetch(step, signal, deps.imap ?? {}, decodeCursor(job.cursor, "imap"));
        default: throw new AdapterError("not_implemented");
      }
    },
  };
}
