# IMAP and SMTP adapter

The adapter is disabled in the default registry. Constructing `new ImapAdapter()` leaves mail operations at `not_implemented` and health at `error`. This module adds no onboarding, account grants, configuration, migration or tool changes.

## Integration requirements

- Inject `ImapOptions.provision(account)` from a trusted lookup scoped by user, account, provider, mailbox address and ownership. Return `undefined` for every unprovisioned account. Return a verified `username` and IMAP `host`, plus `smtpHost` for sending. Never construct this authorization from tool input or the credential record alone.
- Pass decrypted per-call credentials with matching `username`, `host`, `imapPassword` and, for send, `smtpHost`. Both protocols use the same login. Ports may be omitted. The only accepted values are 993 and 465 respectively. Health checks IMAP login only.
- Only own mailboxes in good standing qualify. Draft operations require the draft grant. Sending also requires the send grant and confirm policy. Shared write policy currently blocks IMAP. Before enabling it, integrate verified grants and keep the existing durable approval, re-read, atomic claim and outcome recording around every submission. The adapter does not store approvals or deduplicate independent calls.
- Supply exact full paths in `draftsFolder` and `sentFolder` when needed. Otherwise the server must identify the folder by its special-use flag. Set `appendSent` only if the server does not archive outgoing mail. It defaults to off.
- The optional `resolve`, `imap` and `smtp` factories are trusted test dependencies. Production should use the defaults.

## Reads and limits

IMAP uses implicit TLS with certificate verification and a minimum of TLS 1.2. SMTP uses the same policy. Each session resolves a DNS hostname, rejects the whole result if any address is disallowed, and connects to one public IP with the original name for SNI and certificate validation. Sessions are short-lived. Each process allows four concurrent sessions per user and account on a hostname, with a combined ceiling of 32 across all accounts on that hostname. IMAP and SMTP share these limits. Additional requests get `rate_limited`. A 15-second deadline covers the operation, including DNS and optional archiving. Caller cancellation closes the active session. A pending system lookup may finish later but cannot open a connection.

Search defaults to INBOX. Each page searches at most 8,192 UIDs, newest UID first, and fetches metadata for at most 100 candidates. Sender, recipient, subject and text use IMAP SEARCH semantics. Date filtering uses INTERNALDATE with inclusive UTC seconds. Attachment filtering uses BODYSTRUCTURE. Summary snippets are empty. Sparse ranges and local filters can yield short or empty pages with a continuation. Keep the same filters and limit when continuing.

Opaque handles bind the account, server identity, folder, UIDVALIDITY and UID. Cursors also bind the search. They grant no access. Each read checks the selected folder and UIDVALIDITY, fetches by UID and verifies the returned UID. File handles also bind the part index, metadata and decoded bytes.

Full reads request at most 4 MiB plus one overflow byte and require a matching RFC822.SIZE. Servers that estimate RFC822.SIZE are incompatible when the estimate differs from the fetched byte count. The parser allows 64 KiB of headers per part and 256 MIME nodes. Each body representation is limited to 200,000 characters. Attachment reads cap the enclosing MIME message at 512 KiB plus 1.4 times the requested decoded limit, rounded up. A small file in a large message can therefore return `too_large`. Embedded messages are unsupported. The decoded file cap is 2,000,000 bytes.

## Drafts and delivery

APPEND requires a server-confirmed APPENDUID. The adapter verifies the stored bytes and Draft flag before returning an ID. Servers that rewrite MIME during APPEND, even by changing line endings, are incompatible. A lost or unusable APPEND reply or failed readback can leave an orphan draft. Check Drafts before trying again. Replies and forwards allow two 4 MiB reads in one session plus 4 MiB for protocol traffic. The adapter never guesses the UID or retries the write. Replies use the parent Message-ID. Forwards quote the parent's plain text. Only inline attachment inputs are supported.

Snapshots are internal and must never be logged or persisted. The hash covers the verified sender, To, Cc, Bcc, headers, bodies, attachments and exact SMTP MIME. The stored draft retains Bcc. Its complete folded Bcc field is removed **before approval** from the bytes used for SMTP and the optional Sent copy. Submission re-reads the bound draft, verifies the hash and supplies an explicit SMTP envelope including blind recipients. The draft stays in the mailbox.

One claimed operation makes at most one SMTP submission. Partial acceptance, lost acknowledgement or cancellation during submission returns `send_unknown`. Never replay an uncertain send. A definitive SMTP refusal fails the operation. After acceptance, failure to archive the copy leaves the result successful. SMTP provides no IMAP message ID, so success returns an empty result.

## Verification

Run `npm test -- test/imap.test.ts` for offline tests with synthetic DNS, fake clients and in-memory protocol streams for ImapFlow and Nodemailer. These tests do not exercise live TLS handshakes, server-specific folder discovery or provider delivery.
