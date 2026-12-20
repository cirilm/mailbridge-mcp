# MailBridge MCP status

Updated 20 December 2026 for the `search_messages` and `get_message` tool layer
(branch `feat/search-read-messages`, based on `f2ea690`, v0.1.0).

**Early development.** The server can list accounts already stored in PostgreSQL,
and the search and message tools are implemented against the shared adapter
contract. At this revision the Gmail, Microsoft 365 and IMAP adapters are still
stubs, so no provider can connect a new mailbox, read mail, create a draft or
send a message end to end. MailBridge is not ready for production.

## What works in the code

- The [HTTP server](src/index.ts) exposes `/healthz` and a stateless `/mcp`
  endpoint with bearer-token authentication.
- The [store](src/db/store.ts) supports user-scoped account and credential
  lookups and audit writes. [Credential encryption](src/crypto/credentials.ts)
  binds each encrypted record to its account.
- The [tool registry](src/tools/index.ts) defines six tools. `list_accounts` needs no
  provider. `search_messages` and `get_message` ([read tools](src/tools/read.ts))
  are implemented on top of the [shared read contract](src/adapters/read.ts) and
  its error codes, and are tested against mocked adapters. They return
  `not_implemented` or `provider_error` until real adapters are present. Their
  behavior is described in [docs/tools.md](docs/tools.md#reading-mail).
- Search covers one account with a continuation cursor, or all accounts with a
  per-account limit, bounded fan-out, partial success and per-account cursors.
  A cursor is rejected together with `account_id: "all"`. `get_message` bounds
  the text and HTML bodies separately and reports truncation.
- Read errors are fixed codes with fixed messages. Reads are scoped to the
  current user's accounts, are audited, and are withheld when the audit write
  fails.
- [Send policy](src/policy/sendPolicy.ts) includes draft-only restrictions,
  recipient checks and approval validation. Sending remains disabled.

## Open work

| Area | Current limitation | Next step |
| --- | --- | --- |
| Onboarding | OAuth callbacks and token refresh are missing. Read tools can only use an access token that was provisioned beforehand, and `credentialsFor` does not refresh it. | Connect Microsoft 365 and Gmail accounts and test renewal. |
| Search and retrieval | The tool layer is done, but all [provider adapters](src/adapters) are still stubs at this revision. IMAP has no read path. The tools assume the Gmail and Graph read adapters use an `accessToken` already stored for the account. | Land the Gmail and Graph read adapters on the shared contract and test the tools against them. |
| Error mapping | The shared `errors.ts` at this revision still maps HTTP 403 to `auth_expired`. [docs/tools.md](docs/tools.md#errors-for-read-tools) documents 403 as `provider_error`, which a separate follow-up to the shared contract is meant to deliver. The new tests compare 403 with `errorFromStatus(403)` rather than a fixed code. | Change the mapping in the shared contract, then confirm the documented behavior. |
| Attachments | `get_attachment` returns `not_implemented`. | Add file storage, size limits and text extraction. |
| Drafts | `create_draft` accepts attachments but omits them from the adapter input. | Pass attachments through or reject unsupported inputs explicitly before enabling drafts. |
| Sending | Telegram approval is an [interface](src/telegram/approval.ts) only. | Implement single-use approval, recheck draft contents and enforce rate limits before sending. |
| Local setup | The migration and development scripts read the process environment. Copying `.env` alone does not populate it. | Document environment loading or add it to both scripts. |

## Next milestone

Complete the [P0 read path](README.md#roadmap). For both Microsoft 365 and
Gmail, verify that a test user can connect a mailbox, renew access, page
through search results, open a message and retrieve an attachment. Include
tests for expired credentials and partial failures across accounts.

## Verification

[CI passed for dcfc288](https://github.com/cirilm/mailbridge-mcp/actions/runs/50602745489),
before the read contract and this increment. CI has not been run for this increment.

Locally, on this branch, `npm run typecheck`, the full `npm test` suite (100 tests
across four files) and `npm run build` pass. The [tool tests](test/tools.test.ts)
drive the real MCP server through an in-memory client with mocked adapters and
synthetic data. They cover mapping, truncation, cursors, fan-out, partial and total
failure, account scoping, audit and error text. No live mailbox, provider API,
database or Telegram bot was exercised.
