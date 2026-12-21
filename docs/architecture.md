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

Supporting services: Postgres (accounts, policy, audit, encrypted credentials) · Redis/Valkey (one-time OAuth state, refresh locks)
                     · optional S3-compatible store for attachment links (off unless explicitly enabled)
```

## Request path

1. The client calls a tool with its bearer token (OAuth 2.1 from P3).
2. The service maps the token to a user and checks the requested account belongs to that user. Every database query is scoped by `user_id`.
3. Policy is applied (recipient rules, rate limits, send policy).
4. Stored credentials are decrypted and, for OAuth accounts, checked against the account (provider, user, own mailbox, persisted status) and exchanged for a fresh access token under a per-account Redis lock, see [Wiring](#wiring) and [OAuth onboarding and refresh](#oauth-onboarding-and-refresh).
5. The adapter calls the provider and returns the normalized model. All mail content is marked `untrusted: true`.
6. An audit row is written. Message bodies are never logged or stored.

## Read flow

| # | Step |
| --- | --- |
| 1 | Client calls `search_messages` (one account or `all`) |
| 2 | Service resolves user, account, token; fans out per mailbox for `all` |
| 3–4 | Adapter searches: Graph `$search`, Gmail `q=`, IMAP `SEARCH` |
| 5 | Client gets a normalized, untrusted list |
| 6–8 | `get_message` / `get_attachment`: adapter reads message content and attachment metadata, then resolves the selected file |
| 9 | The adapter fetches the bytes (at most 2,000,000, strictly bounded); `text` mode extracts allow-listed UTF-8 text. Planned, not built: OCR and caching by file hash |
| 10 | Client gets bounded text, base64, or (only if the operator enabled link mode) a presigned link valid for at most 15 minutes |
| 11 | Audit row (no body) |

### Gmail attachment identity

Gmail can rotate `body.attachmentId` between reads. For an immutable `partId`, MailBridge returns `mb1.` followed by the unpadded base64url SHA-256 digest of the UTF-8 JSON array `[accountId, providerMessageId, partId]`. The handle identifies a part and grants no access. Part IDs are numeric dotted paths up to 128 characters. Only the root can use the empty string.

After authorization, `get_attachment` rereads the full message and requires a single matching handle. It rejects duplicate part or download IDs across the bounded tree and uses only the fresh download ID in the Gmail URL. A part without a part ID requires an exact unique raw ID outside the reserved version namespace. Filename and size never select a part. P1 draft source attachments must use the same authorized source-message resolution.

## Wiring

`src/app.ts` builds the HTTP application from injected collaborators (database store, Redis, master key, logger, provider `fetch`, adapters, storage factory) and returns a server that is not listening; importing it has no side effects. `src/index.ts` reads the environment, connects PostgreSQL and Redis and starts listening. [The runtime](../src/runtime.ts) shares one PostgreSQL pool across the store and optional grammY approval channel. [Binding code issuance](telegram.md#operator-setup) runs separately as a local operator CLI. Tests build the same application with fakes and drive it through a real loopback HTTP server and an MCP client.

Each `/mcp` request authenticates a bearer token, creates one MCP server through `createMailbridgeServer` with the user's context and the tool dependencies, and discards it afterwards (stateless). Start-up configuration errors are fixed, sanitized messages that name settings, never values; no error object is logged anywhere in the request path.

**Attachment links are strictly opt-in.** The link storage exists only if `ATTACHMENT_LINKS_ENABLED=true` and a complete, valid S3 configuration (HTTPS origin, bucket, region, access key, secret key; lifetime 1 to 900 seconds) is present; it is built by the existing S3 storage factory from those values alone (no AWS environment, profile or default endpoint; no R2). Otherwise no storage client is created and `get_attachment` refuses link mode before it fetches anything. Settings left over in an environment or compose file never switch it on. The bucket must be private and must expire the `attachments/` prefix itself: MailBridge does not delete uploaded objects after a link expires.

## OAuth onboarding and refresh

Own-mailbox onboarding for Gmail and Microsoft 365 (`src/oauth`): `POST /oauth/{provider}/start` (bearer-authenticated) stores a two-minute single-use ticket in Redis and returns a launch URL; the launch route sets a random browser-binding cookie (only its hash is stored) and redirects to the provider with PKCE and a ten-minute single-use state; the callback checks state, binding and issuer, exchanges the code, requires the [scopes for the selected access](../README.md#write-consent) and a refresh token, reads the identity from the provider's API (ID tokens are never trusted) and stores the account in one transaction scoped to the user. A reconnect is accepted only for the same provider, mailbox type `own` and the same immutable provider subject. Microsoft requires an explicit tenant GUID.

`CredentialService.credentialsFor` is the only place refresh tokens are used:

- Records that are not OAuth records (access token only, IMAP) are returned exactly as stored.
- An OAuth record is used only when the stored provider equals the account's provider (persisted and as passed by the caller) and the account is an own mailbox of this user; otherwise it fails closed before any token is returned or any request is made.
- The account status is re-read from the database on every call, never taken from the caller's copy, and again after the refresh lock is acquired. `reauth_required` fails with `auth_expired` while the stored credentials are the ones the status was read with; if a reconnect replaced them in between, the new credentials are used.
- An expired token is refreshed by one process at a time (Redis lock with owner-checked release). The result is written with a compare-and-swap on the exact encrypted record that was read, before the new token is used; a lost swap means a reconnect or another refresh won and the row is read again. `invalid_grant` marks the account with the same compare-and-swap.
- Adapters only ever receive `{ accessToken }`.

Automated tests use synthetic provider responses. See [live verification status](../STATUS.md).

## Send flow

| # | Step |
| --- | --- |
| 1 | Client calls `create_draft` |
| 2–3 | Service resolves attachments, checks recipient rules, size and rate limits |
| 4 | Adapter saves the draft in the real mailbox (Graph or Gmail draft) |
| 5 | Client gets `draft_id`. **`draft_only` accounts stop here**: the user sends from their own mail app |
| 6 | On `confirm` accounts with both write grants, a private owner binding and Telegram enabled, the client calls `send_draft` |
| 7 | Private Telegram prompt shows account, To/Cc, Bcc count, subject, filenames and Approve / Reject buttons |
| 8 | Approve consumes a [pending intent](approval-foundation.md) bound to owner, account, draft and hash within ten minutes of creation |
| 9 | Re-read and verify the snapshot before claiming a single send (Graph snapshot and changeKey, Gmail approved MIME) |
| 10–11 | Audit row with recipient and attachment hashes. The client receives only pending status at step 6. The channel finalizes the outcome. |

## Credentials

- Refresh tokens and IMAP passwords are encrypted per account with AES-256-GCM using envelope encryption. The account ID is bound as authenticated data, so a blob cannot be moved between accounts. Records are additionally checked against the account's provider and mailbox type before use.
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

Only the service (MCP endpoint, onboarding, OAuth callbacks and optional Telegram webhook) is reachable from the internet, behind a reverse proxy. Postgres and Redis stay on the internal network. If attachment links are enabled, the bucket is reachable only through presigned links (public access blocked) and its lifecycle rule is part of the deployment.
