# MailBridge MCP status

Reviewed 20 December 2026 at `dcfc288` (v0.1.0).

**Early development.** The server can list accounts already stored in PostgreSQL.
No provider can connect a new mailbox, read mail, create a draft or send a message
end to end. MailBridge is not ready for production.

## What works in the code

- The [HTTP server](src/index.ts) exposes `/healthz` and a stateless `/mcp`
  endpoint with bearer-token authentication.
- The [store](src/db/store.ts) supports user-scoped account and credential
  lookups and audit writes. [Credential encryption](src/crypto/credentials.ts)
  binds each encrypted record to its account.
- The [tool registry](src/tools/index.ts) defines six tools. Only `list_accounts`
  can complete its intended operation without a provider implementation.
- [Send policy](src/policy/sendPolicy.ts) includes draft-only restrictions,
  recipient checks and approval validation. Sending remains disabled.

## Open work

| Area | Current limitation | Next step |
| --- | --- | --- |
| Onboarding | OAuth callbacks and token refresh are missing. | Connect Microsoft 365 and Gmail accounts and test renewal. |
| Search and retrieval | All [provider adapters](src/adapters) are stubs. Search drops continuation cursors. | Implement paginated search and message retrieval for both P0 providers. |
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

[CI passed for dcfc288](https://github.com/cirilm/mailbridge-mcp/actions/runs/50602745489).
The six [unit tests](test) cover credential encryption and send policy.
The review did not exercise a live mailbox, database or Telegram bot.
