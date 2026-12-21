# IMAP and SMTP adapter

## Operator setup

Apply migrations through 008. Set `IMAP_ENABLED=true` on the server and in the operator process. This flag and
`OCR_ENABLED` default to `false` and accept only literal `true` or `false`. Disabled, shared and
unprovisioned IMAP accounts return `not_implemented`. There is no HTTP or MCP provisioning route.

Build with `npm run build`. Supply the existing `DATABASE_URL` and `MASTER_KEY` securely. Pipe a single
app password line from a trusted secret reader into the following command. The reader must write only
the password to stdout. Never put the password in arguments, environment variables or shell history.

```sh
secret-reader | node dist/provision-imap.js --user USER_ID --address owner@example.test --host imap.example.test
```

Replace the example reader and mailbox settings. Interactive input and file redirection are refused.
The operator must verify mailbox ownership and both server names independently. The CLI verifies an
IMAP login over the secure transport before writing anything. It cannot verify sender identity or SMTP
delivery. Both protocols use the same credentials. Only the encrypted account envelope holds the password.

- Add `--organize` separately to permit [organization](mail-foundation.md). Move and archive require native MOVE, UIDPLUS and a verified destination UID. Polling only needs read access.
- The username defaults to the normalized address. A different `--username` requires `--override` unless
  only case differs. The database records the override and verification time.
- The default is read-only with empty grants and policy `draft_only`. Add `--draft` to create drafts.
  For approval-based sending, supply all of `--draft --send --confirm --smtp smtp.example.test`.
  [Telegram setup](telegram.md#operator-setup) is also required. The server checks grants, quota,
  recipient rules and audit, verifies the approved snapshot again and claims the send atomically.
- Use `--drafts` and `--sent` for full folder paths when special-use flags are unavailable.
  Add `--append` only if SMTP does not archive sent mail.
- Provisioning only creates accounts. Existing addresses, including OAuth accounts, cannot be reused.
  OAuth cannot reconnect an IMAP account. There is no credential rotation command yet.
- A transaction locks the same user row as OAuth onboarding and limits each user to four IMAP accounts
  across hosts, at most 16 concurrent sessions per host per process. Other accounts can still succeed
  during a partial search when one account gets `rate_limited`.

The server loads settings with each scoped account lookup, including write rechecks. A private WeakMap
binds them to the exact account object. The adapter checks provider, ownership, address, user, account,
login and host before use. Tool inputs and encrypted credentials alone cannot authorize an account.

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
