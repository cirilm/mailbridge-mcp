# Architecture

MailBridge MCP is one TypeScript service. MCP clients talk to it over streamable HTTP; it talks to mail providers through three adapters that share one interface.

```
                 ┌──────────────────────────── Mail service (TypeScript) ───────────────────────────┐
MCP clients ───▶ │ MCP endpoint · auth · onboarding · account routing · send policy · audit         │ ───▶ Telegram bot
(Claude, agents) │                                                                                    │      (send approval)
                 │   M365 adapter            Gmail adapter            IMAP adapter                    │
                 │   msal-node + Graph       googleapis               imapflow + nodemailer           │
                 └─────────┬───────────────────────┬────────────────────────┬─────────────────────────┘
                           ▼                       ▼                        ▼
                     Microsoft 365               Gmail                Any IMAP/SMTP host

Supporting services: Postgres (accounts, policy, audit, encrypted credentials) · Redis/Valkey (token locks, rate limits)
                     · S3-compatible file store (attachments, extracted text, OCR worker)
```

## Request path

1. The client calls a tool with its bearer token (OAuth 2.1 from P3).
2. The service maps the token to a user and checks the requested account belongs to that user. Every database query is scoped by `user_id`.
3. Policy is applied (recipient rules, rate limits, send policy).
4. Stored credentials are decrypted and, for OAuth accounts, exchanged for a fresh access token under a per-account Redis lock.
5. The adapter calls the provider and returns the normalized model. All mail content is marked `untrusted: true`.
6. An audit row is written. Message bodies are never logged or stored.

## Read flow

| # | Step |
| --- | --- |
| 1 | Client calls `search_messages` (one account or `all`) |
| 2 | Service resolves user, account, token; fans out per mailbox for `all` |
| 3–4 | Adapter searches: Graph `$search`, Gmail `q=`, IMAP `SEARCH` |
| 5 | Client gets a normalized, untrusted list |
| 6–8 | `get_message` / `get_attachment`: adapter fetches body and binaries; mailparser splits MIME |
| 9 | Files go to the file store; text extracted, OCR for scans; cached by file hash |
| 10 | Client gets clean text plus a 15-minute signed link per file |
| 11 | Audit row (no body) |

## Send flow

| # | Step |
| --- | --- |
| 1 | Client calls `create_draft` |
| 2–3 | Service resolves attachments, checks recipient rules, size and rate limits |
| 4 | Adapter saves the draft in the real mailbox (Graph draft, Gmail draft, IMAP APPEND to Drafts) |
| 5 | Client gets `draft_id`. **`draft_only` accounts stop here**: the user sends from their own mail app |
| 6 | On `confirm` accounts the client calls `send_draft` |
| 7 | Telegram message to the owner: account, recipients, subject, attachments, Approve / Reject |
| 8 | Approve issues a one-time token bound to user, draft and content hash, valid 10 minutes |
| 9 | Draft is re-read; if unchanged it is sent (Graph send, Gmail `drafts.send`, or SMTP + APPEND to Sent) |
| 10–11 | Audit row with recipients and attachment hashes; client gets the sent status |

## Credentials

- Refresh tokens and IMAP passwords are encrypted per account with AES-256-GCM using envelope encryption. The account ID is bound as authenticated data, so a blob cannot be moved between accounts.
- The master key comes from the environment or a KMS; it is never stored in the database or the repository.
- OAuth consent runs through this service's own callbacks; operators register their own Entra and Google apps.

## Provider limits

| Provider | Path | Limit |
| --- | --- | --- |
| Microsoft 365 | Inline attachment | 3 MB per file |
| Microsoft 365 | Upload session | 150 MB per file |
| Gmail | Whole message | 25 MB |
| IMAP/SMTP | Server-defined | SMTP `SIZE` extension; default cap 20 MB |

## Exposure

Only the service (MCP endpoint, sign-up/onboarding pages, OAuth callbacks) is reachable from the internet, behind a reverse proxy. Postgres, Redis and the file store stay on the internal network.
