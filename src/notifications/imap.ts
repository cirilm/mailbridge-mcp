/**
 * IMAP polling by UIDNEXT with UIDVALIDITY, over the existing pinned transport and the trusted provision attached to the
 * account instance the repository returned. INBOX only, read-only SELECT, UID numbers only: no message is fetched.
 *
 * A first sync, a UIDVALIDITY change and an impossible cursor all baseline silently at the current UIDNEXT.
 */
import { AdapterError } from "../adapters/errors.js";
import { authorize, check, imap, safeError, type ImapOptions } from "../adapters/imap-transport.js";
import { encode, scopeFor } from "../adapters/imap-read.js";
import { REQUEST_DEADLINE_MS } from "../adapters/read.js";
import { provision } from "../db/imap.js";
import type { Page } from "../db/notifications.js";
import { buildPage, type ImapCursor } from "./cursor.js";
import { IMAP_UID_SPAN, MAX_PAGE_IDS } from "./limits.js";
import type { Stepper } from "./types.js";

export type ImapTransport = Omit<ImapOptions, "provision">;
const uint = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const bad = () => new AdapterError("provider_error");

export async function imapFetch(step: Stepper, signal: AbortSignal, transport: ImapTransport, cursor: ImapCursor | undefined): Promise<Page> {
  return step.run(async ({ account, creds }) => {
    try {
      const options: ImapOptions = { ...transport, provision };
      const connection = authorize(options, account, creds);
      const scope = scopeFor(account, connection);
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(transport.deadlineMs ?? REQUEST_DEADLINE_MS, REQUEST_DEADLINE_MS))]);
      return await imap(options, connection, deadline, async (client, local) => {
        check(local);
        const box = await client.mailboxOpen("INBOX", { readOnly: true });
        const validity = typeof box?.uidValidity === "bigint" ? Number(box.uidValidity) : NaN;
        if (!box || box.path !== "INBOX" || !uint(validity) || !uint(box.uidNext)) throw bad();
        const uidNext = box.uidNext;
        // First sync, UIDVALIDITY change, or a cursor ahead of the server: silent baseline.
        if (!cursor || cursor.y !== validity || cursor.n > uidNext) return buildPage({ p: "imap", y: validity, n: uidNext }, []);
        const last = uidNext - 1;
        if (cursor.n > last) return buildPage(cursor, []);
        const lower = cursor.n;
        const upper = Math.min(last, lower + IMAP_UID_SPAN - 1);
        check(local);
        const found = await client.search({ uid: `${lower}:${upper}`, deleted: false }, { uid: true, strict: true });
        if (!Array.isArray(found) || found.length > IMAP_UID_SPAN || new Set(found).size !== found.length ||
            found.some(n => !uint(n) || n < lower || n > upper)) throw bad();
        const uids = [...found].sort((x, y) => x - y);
        const taken = uids.slice(0, MAX_PAGE_IDS);
        const next = uids.length > MAX_PAGE_IDS ? taken[taken.length - 1]! + 1 : upper + 1;
        const ids = taken.map(uid => account.accountId + ":" + encode(scope, { folder: "INBOX", validity, uid }));
        return buildPage({ p: "imap", y: validity, n: next }, ids, next <= last);
      });
    } catch (e) {
      throw safeError(e);
    }
  });
}
