# MailBridge MCP status

Updated 20 December 2026 (v0.1.0).

**Early development.** `search_messages` and `get_message` work end to end against the Gmail and Microsoft 365
(Graph) read adapters, but only with synthetic data and only for an account whose **access token was provisioned
beforehand**. Nothing has been run against a live mailbox or a real provider API. No provider can connect a new
mailbox, refresh a token, download an attachment, create a draft or send a message. MailBridge is not ready for
production.

## What works in the code

- The [HTTP server](src/index.ts) exposes `/healthz` and a stateless `/mcp` endpoint with bearer-token
  authentication.
- The [store](src/db/store.ts) supports user-scoped account and credential lookups and audit writes.
  [Credential encryption](src/crypto/credentials.ts) binds each encrypted record to its account.
- The [tool registry](src/tools/index.ts) defines six tools. `list_accounts` needs no provider.
  `search_messages` and `get_message` ([read tools](src/tools/read.ts)) read through the
  [shared read contract](src/adapters/read.ts). The other three tools are not usable yet (see Open work).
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
- [Send policy](src/policy/sendPolicy.ts) includes draft-only restrictions, recipient checks and approval
  validation. Sending remains disabled.

## Limits of the read path

- **Credentials:** the adapters use the `accessToken` stored for the account. There is no OAuth callback and no token
  refresh, so an expired token gives `auth_expired` until someone provisions a new one.
- **Gmail metadata is heuristic.** Search results come from `format=metadata`, which may omit the part tree, so
  `has_attachment` is inferred from the top-level content type (`multipart/mixed`) unless the search itself filtered
  on attachments. `get_message` is exact. `since`/`until` are enforced to the second on the returned messages, so a
  page can hold fewer than `limit` messages (also when a message disappears between list and detail) while
  `next_cursor` is still set. Gmail returning more IDs than the limit is a `provider_error`.
- **Graph text searches** can likewise return short pages with a cursor, because `unread`, `has_attachment` and the
  exact date range are checked on each page.
- Dates before 1970 and date-times without a `Z` or `±hh:mm` offset are rejected.
- Attachments: only metadata (name, type, size, inline flag). No attachment content is requested, stored or
  returned.
- IMAP has no read path and returns `not_implemented`.
- **No live tests.** All tests use synthetic data and a synthetic `fetch`. Provider behavior that cannot be
  confirmed that way (for example the exact `after:`/`before:` boundary Gmail applies, `$search` ranking and
  Graph's paging) is unverified against the real services.

## Open work

| Area | Current limitation | Next step |
| --- | --- | --- |
| Onboarding | OAuth callbacks and token refresh are missing. Read tools can only use an access token that was provisioned beforehand, and `credentialsFor` does not refresh it. | Connect Microsoft 365 and Gmail accounts and test renewal. |
| Live verification | Nothing has run against Gmail, Microsoft Graph, PostgreSQL or a real MCP client. | Run the read path against a test mailbox for each provider and compare with the synthetic tests. |
| Search and retrieval | Gmail search metadata is heuristic (see above). IMAP has no read path. Gmail shared mailboxes are not supported. | Confirm the heuristics live, then add IMAP and shared Gmail access. |
| Attachments | `get_attachment` returns `not_implemented`. | Add file storage, size limits and text extraction. |
| Drafts | `create_draft` accepts attachments but omits them from the adapter input. | Pass attachments through or reject unsupported inputs explicitly before enabling drafts. |
| Sending | Telegram approval is an [interface](src/telegram/approval.ts) only. | Implement single-use approval, recheck draft contents and enforce rate limits before sending. |
| Local setup | The migration and development scripts read the process environment. Copying `.env` alone does not populate it. | Document environment loading or add it to both scripts. |

## Next milestone

Complete the [P0 read path](README.md#roadmap). For both Microsoft 365 and Gmail, verify that a test user can
connect a mailbox, renew access, page through search results, open a message and retrieve an attachment. Include
tests for expired credentials and partial failures across accounts.

## Verification

CI has not run on this revision.

Locally, `npm run typecheck`, the full `npm test` suite (367 tests across seven files) and `npm run build` pass. The
[integration tests](test/integration.test.ts) drive the real MCP server through an in-memory client and the real
Gmail and Graph adapters, with a synthetic `fetch`. They cover pagination, partial failure, an actual HTTP 403,
date ranges and cursors, message reads, and a timeout that stops queued Gmail requests. The [tool
tests](test/tools.test.ts) cover the tool layer with mocked adapters, and the adapter and contract tests pin
provider behavior. No live mailbox, provider API, database or Telegram bot was exercised.
