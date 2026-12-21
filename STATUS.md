# MailBridge MCP status

Updated 21 December 2026 (v0.1.0).

**Early development.** The P0 read path is implemented end to end in code: own-mailbox OAuth onboarding and token
refresh for Gmail and Microsoft 365, `search_messages`, `get_message` and `get_attachment`, wired into one server.
Local verification passed with PostgreSQL, Valkey and an HTTPS S3-compatible bucket using synthetic mail.
**The Gmail and Microsoft 365 read paths passed live checks on 21 December 2026**, including repeat
attachment downloads. Search edge cases, reconnect and revocation still need live checks.
Gmail and Graph writes and Telegram approvals have synthetic provider coverage only. MailBridge is not ready for production.

## What works in the code

- [Organization and notifications](docs/mail-foundation.md) add seven optional tools after migration 008. Both groups default off. Loopback and disposable PostgreSQL tests use synthetic mail and injected transports. No live P4 verification has been performed. Provider consent, moves, watches, subscriptions, proxy enforcement and Telegram alerts still need isolated live checks.

- [Public mode](docs/self-hosting.md) supports scoped federated access, optional OIDC signup and durable quotas. Private SQL tokens support partial grants. Existing users remain unlinked. Verification used a synthetic issuer, JWKS and Valkey doubles with disposable PostgreSQL. Live federation, key rotation, proxy limits and the Valkey counter script remain unverified.

- The [HTTP application](src/app.ts) exposes `/healthz`, a stateless `/mcp` endpoint with bearer-token
  authentication, `/oauth/*` onboarding and the optional `/telegram/webhook` route. It is built from injected collaborators and has no import side
  effects; [src/index.ts](src/index.ts) starts the server through [the runtime](src/runtime.ts). Each request builds its
  MCP server with `createMailbridgeServer`. Start-up errors are sanitized (they name settings, never values) and no
  error object is logged.
- **OAuth onboarding** ([src/oauth](src/oauth)): `POST /oauth/{gmail|m365}/start` (bearer), one-time launch URL, binding
  cookie, PKCE, callback, identity from provider APIs, own mailbox only, **read-only by default** (`gmail.readonly`; `Mail.Read`,
  `User.Read`, `offline_access`), Microsoft tenant GUID required. A reconnect keeps the account and is accepted only for
  the same provider, own mailbox and immutable subject.
- **Token refresh** ([refresh.ts](src/oauth/refresh.ts)): Redis lock, compare-and-swap persistence before use, `invalid_grant`
  marks `reauth_required`. An OAuth record is used only for the own mailbox of the provider it belongs to (provider,
  user and mailbox type are checked before a token is returned, otherwise it fails closed). The account status is read
  from the database on every call and again after the lock, so a stale `reauth_required` copy neither blocks a reconnected
  account nor lets a rejected refresh token be tried again. Legacy access-token-only and IMAP records are unchanged.
- **Attachment links are opt-in** (`ATTACHMENT_LINKS_ENABLED=true`, explicit HTTPS endpoint, bucket, region and credentials,
  lifetime at most 900 seconds, no ambient AWS configuration, no R2). Disabled otherwise, whatever else is in the
  environment; invalid or incomplete settings stop the start.
- The [store](src/db/store.ts) supports user-scoped account and credential lookups and audit writes.
  [Credential encryption](src/crypto/credentials.ts) binds each encrypted record to its account.
- The [tool registry](src/tools/index.ts) defines six default tools. `list_accounts` needs no provider.
  `search_messages` and `get_message` ([read tools](src/tools/read.ts)) read through the
  [shared read contract](src/adapters/read.ts). [`get_attachment`](src/tools/attachment.ts) returns bounded text,
  base64, or (when enabled) a presigned link. [Write tools](docs/tools.md#writing-mail) require separate mailbox consent.
  Behavior is described in [docs/tools.md](docs/tools.md#reading-mail).
- **Gmail** ([adapter](src/adapters/gmail.ts)): REST over `fetch` with the stored access token. Search lists message
  IDs, then fetches metadata for each (at most 5 requests at a time). `get_message` reads `format=full` and returns
  text, HTML and attachment *metadata*. Own mailboxes only; a shared mailbox returns `not_implemented`.
- **Microsoft 365** ([adapter](src/adapters/m365.ts)): Microsoft Graph `v1.0` over `fetch` with the stored access
  token. Own and shared mailboxes. A search with `query`, `from`, `to` or `subject` uses `$search` (Graph's relevance
  order, some constraints checked by the adapter); any other search uses `$filter` with newest-first order. See the
  header of [m365-query.ts](src/adapters/m365-query.ts).
- Searching covers one account with a continuation cursor, or all accounts with a per-account limit, bounded
  fan-out, partial success and per-account cursors. A cursor is rejected together with `account_id: "all"`.
  `get_message` bounds the text and HTML bodies separately and reports truncation.
- **Dates** mean the same everywhere: `since` and `until` are inclusive at whole-second UTC precision, a date-only
  `until` covers that whole UTC day, and the same input is valid or invalid for the tools, Gmail and Graph alike. A
  cursor is bound to the meaning of the dates and the page size, not to how they were written.
- **Cancellation:** every account read has a 30 second deadline. When it passes, the read is aborted: requests in
  flight are cancelled and no further Gmail detail request is started. A credential lookup that finishes after the
  deadline starts no request. The abort signal is separate from the search query and from the 15 second per-request
  deadline.
- Read errors are fixed codes with fixed messages (HTTP 403 is `provider_error`, 401 is `auth_expired`). Reads are
  scoped to the current user's accounts, are audited, and are withheld when the audit write fails.
- [Write consent](README.md#write-consent) is per mailbox. A read-only reconnect clears all write grants and
  leaves the send policy in place. Refresh can narrow grants. Sending requires draft and send grants and `confirm`.
- [Telegram approvals](docs/telegram.md#operator-setup) default to off. Operators register the webhook manually
  and issue a single-use binding code from a private terminal. Only the bound owner's exact private message can
  authorize the unchanged draft. The [write store](src/db/writes.ts) records one submission claim. Recovery
  retries due Telegram edits and leaves uncertain submissions blocked.

## Limits of the read path

- **Credentials:** the adapters get an access token from the credential layer. Onboarded accounts are refreshed
  automatically; older access-token-only records are used as stored and give `auth_expired` once the token expires.
  Google refresh tokens of an app in *Testing* status last seven days (per Google's documentation), after which the
  mailbox must be reconnected; tenants can revoke consent at any time.
- **Gmail metadata is heuristic.** Search results come from `format=metadata`, which may omit the part tree, so
  `has_attachment` is inferred from the top-level content type (`multipart/mixed`) unless the search itself filtered
  on attachments. `get_message` is exact. `since`/`until` are enforced to the second on the returned messages, so a
  page can hold fewer than `limit` messages (also when a message disappears between list and detail) while
  `next_cursor` is still set. Gmail returning more IDs than the limit is a `provider_error`.
- **Graph text searches** can likewise return short pages with a cursor, because `unread`, `has_attachment` and the
  exact date range are checked on each page.
- Dates before 1970 and date-times without a `Z` or `±hh:mm` offset are rejected.
- Attachments: `get_message` returns metadata only. `get_attachment` limits: `text` downloads at most 2,000,000 bytes and
  returns at most `max_bytes` (default 200,000) of allow-listed UTF-8 text; `base64` and `link` are strictly at most
  `max_bytes` (1 to 2,000,000). Base64 inflates the result by a third in the model's context.
- **Link mode storage lifecycle is the operator's job.** The link expires after at most 900 seconds; the uploaded object
  does not. Without a bucket lifecycle rule expiring the `attachments/` prefix, uploaded contents persist after the link
  expires. The bucket must also be private (public access blocked) and the key limited to write and read on that prefix.
- Onboarding connects own mailboxes only. Each mailbox requires [new consent](README.md#write-consent) for writes.
- [IMAP/SMTP](docs/imap.md) and [offline OCR](docs/ocr.md) are disabled by default. Both have synthetic integration coverage only. IMAP requires operator provisioning. OCR requires external CPU and memory isolation.
- **Automated tests simulate provider responses.** Live checks covered ordinary pagination. Gmail date
  boundaries and Microsoft Graph `$search` ranking and pagination still need live checks.

## Open work

| Area | Current limitation | Next step |
| --- | --- | --- |
| Onboarding | Private operators can provision SQL tokens. Public federation needs live validation. Consent and forced refresh passed live for both providers. | Verify reconnect and revocation with each provider. |
| Search and retrieval | Gmail search metadata is heuristic (see above). Live IMAP interoperability is unverified. Gmail shared mailboxes are not supported. | Confirm the heuristics live, test IMAP servers and add shared Gmail access. |
| Attachments | Local HTTPS storage passed. Link expiry was observed. Automatic object expiry was not observed. | Verify lifecycle deletion and prefix-specific permissions on the intended storage service. |
| Drafts | Inline and owned source files only. | Verify provider-specific MIME and threading behavior live. |
| Sending | Graph can change between final version check and send. | Verify end-to-end approval and delivery in isolated test mailboxes. |
| Local setup | The migration and development scripts read the process environment, not `.env`. The README loads it with `tsx --env-file=.env`. | Add it to the npm scripts. |

## Next milestone

Check Microsoft Graph `$search` ranking and pagination, Gmail date boundaries and search heuristics,
then verify reconnect and revocation with both providers.

## Verification

### Local approval integration

[Loopback tests](test/runtime-postgres.test.ts) drive a real MCP client and authenticated webhook through the
runtime on disposable PostgreSQL through migration 008. Gmail, IMAP, SMTP and Telegram responses are simulated.
Checks cover private binding, a wrong message, concurrent approval and rejection, unchanged and changed drafts,
expiry, uncertain submission and a failed final edit recovered after restart. Live bot registration, write consent
and actual mail submission remain unverified.

### Live Microsoft 365 verification

On 21 December 2026, revision `69c79b0` passed Chrome consent, mailbox search, forced token refresh,
pagination to a distinct second page and message retrieval through the MCP client. Two downloads
of the same attachment returned identical, nonempty bytes. The message and attachment IDs and
filenames matched across reads. Each download reported the correct decoded byte count.
Graph listed a larger size in the message's attachment metadata.

### Live Gmail verification

On 21 December 2026, revision `070266c` passed OAuth consent in Chrome, mailbox search and a forced
token refresh. Pagination returned a distinct second page of results. Repeated `get_message` calls
returned the same MailBridge attachment handle even as Google changed its attachment IDs.
Both `get_attachment` downloads matched the reported size and were identical byte for byte.

### Local service verification

On 20 December 2026, revision `2f2c319` passed a separate loopback check with the MCP SDK client,
PostgreSQL 17.4, Valkey 8.1.3 and SeaweedFS 4.58. Only the external mail and identity APIs were simulated.

- The schema migration ran once across two invocations. Account and audit rows persisted across a database restart.
- Two server instances shared the same disposable database and Valkey service. Each onboarding flow started
  on one instance and completed on the other. Three concurrent searches across both instances caused one
  refresh per account. The application stored encrypted credentials and released the Valkey locks.
- A simulated Gmail `invalid_grant` persisted `reauth_required`. Reconnecting preserved the account ID,
  default selection and draft-only policy. Stale writes failed, a rejected update rolled back and search
  resumed. Revoking the MCP token prevented further lookup.
- Text and base64 matched the test file. A bucket-scoped key could upload and sign a download but could
  not list objects. The unsigned request and expired link returned HTTP 403. The valid link returned the
  original bytes. The one-day lifecycle rule survived a storage restart. Test objects were deleted explicitly.

### Automated checks

The P2 integration passed local typecheck, build and the disposable PostgreSQL suite. The tests cover
a lost SMTP acknowledgement after submission and durable replay prevention. The Mac skips eleven native OCR tests. All eleven passed separately on a Linux development host with Tesseract 5.3.0 and Poppler 22.12.0 after the synthetic fixture correction. Live TLS, provider-specific folder behavior and SMTP delivery remain unverified.

The P1 runtime integration passed typecheck, build and 1,148 tests in 29 files locally, including the
[private PostgreSQL suites](docs/telegram.md#tests). A separate disposable-database check in a private
pseudoterminal verified CLI issuance, replacement, hash storage and failure for an unknown user.

[CI passed on `2f2c319`](https://github.com/cirilm/mailbridge-mcp/actions/runs/50670908906).

Independent local checks on `070266c` passed `npm run typecheck`, `npm run build` and all 863 tests
across 18 files with `npm test`. The
[wiring tests](test/app-wiring.test.ts) start the real application on a loopback port and drive it with a real MCP
client: authenticated OAuth start, launch and callback for Gmail and Microsoft 365, token refresh, a real tool call
through the real adapters, attachment links through the real S3 storage factory over a fake transport, closed defaults
(including leftover S3 settings), invalid and incomplete settings, status and provider/ownership mismatches, reconnect
after `invalid_grant`, user isolation and log hygiene. [Config](test/config.test.ts), [refresh](test/oauth-refresh.test.ts),
[integration](test/integration.test.ts), [tool](test/tools.test.ts) and adapter tests cover the layers below. Only
loopback sockets are used in the automated suite. The service checks above ran separately.
