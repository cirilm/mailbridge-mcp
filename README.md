# MailBridge MCP

One MCP server for multiple **Microsoft 365** and **Gmail** mailboxes. MCP clients can read and search mail, create drafts with separate consent and request an owner-approved send. [IMAP/SMTP](docs/imap.md) and [offline OCR](docs/ocr.md) are optional and disabled by default.

> Status: early development. Not ready for production use. See [live verification status](STATUS.md).

## Why

Existing MCP mail connectors cover one provider and one account. MailBridge gives one tool surface, one message model and one place to enforce send rules, across every mailbox a user owns.

## Key principles

- **Draft first.** New accounts have read access and a `draft_only` policy. After draft consent, the agent can save drafts for you to send in your mail app. There is no direct-send mode.
- **Human approval.** Sending requires write consent, the `confirm` policy and approval in the owner’s private Telegram chat. MailBridge checks the draft again before submission.
- **Untrusted content.** Every message and attachment is returned marked `untrusted: true`; send rules are enforced server-side, never by the client.
- **No secrets in logs.** Mailbox credentials are encrypted per account (AES-256-GCM); message bodies are never logged or stored.
- **Free and open.** AGPL-3.0, built only on OSI-licensed dependencies.

## Architecture

```
MCP clients ──MCP (streamable HTTP, bearer token)──▶ Mail service (TypeScript)
                                                   ├─ M365 adapter   (msal-node + Microsoft Graph)
                                                   ├─ Gmail adapter  (googleapis)
                                                   └─ IMAP adapter   (imapflow + nodemailer)
                                                  Postgres · Redis/Valkey · optional S3-compatible store for attachment links (off by default) · Telegram bot
```

See [docs/architecture.md](docs/architecture.md) for the full design and [docs/tools.md](docs/tools.md) for the MCP tool catalog.

## Quick start (development)

Requirements: Node.js 22+, a dedicated PostgreSQL database and a dedicated Redis/Valkey for MailBridge.

> The read path passed [local service verification](STATUS.md#local-service-verification) with PostgreSQL,
> Valkey and HTTPS S3-compatible storage. Separate [live mailbox checks](STATUS.md#verification)
> passed for Gmail and Microsoft 365 through repeat attachment downloads.

```bash
git clone <repo-url> mailbridge-mcp && cd mailbridge-mcp
cp .env.example .env            # fill in MASTER_KEY, DATABASE_URL, REDIS_URL and the OAuth app IDs (all untracked)
npm ci
```

- **PostgreSQL and Redis/Valkey.** Give MailBridge its own database, its own database user and its own Redis/Valkey
  (or at least its own Redis user and database number). Do not share them with another application: the Redis holds
  one-time OAuth state and refresh locks, and PostgreSQL holds the encrypted credentials. `docker-compose.yml` contains
  a `postgres` and a `valkey` service with throwaway development passwords for local use only (the compose `app` service
  sets its own `DATABASE_URL` and `REDIS_URL`); when you run the app outside compose, write your own `DATABASE_URL` and
  `REDIS_URL` into `.env`. Use your own passwords anywhere else. Keep both ports on localhost or an internal network.
- **Master key.** `openssl rand -base64 32`. Put it in `.env` only. Losing it makes every stored credential unreadable.
- **Environment.** The scripts read the process environment, not `.env`. Load it with Node's flag, for example
  `npx tsx --env-file=.env src/db/migrate.ts` and `npx tsx --env-file=.env src/index.ts` (or `node --env-file=.env dist/index.js`
  after `npm run build`). The server listens on `http://localhost:8080/mcp`; `/healthz` answers `ok`.
- **No S3 storage is needed.** Attachment download links are off unless you switch them on (see
  [below](#attachment-download-links-optional-off-by-default)); `text` and `base64` modes need no storage.

### Users and MCP tokens

For public access, follow the [self-hosting guide](docs/self-hosting.md) to configure an external issuer, optional signup and quotas. See [tool authorization](docs/tools.md#authorization) for scopes. Mailbox starts always require a bearer token with `connect`.

Private installations default to SQL bearer authentication. Tokens are stored as SHA-256 hashes in
`mcp_tokens`; there is no CLI to create one yet, so an operator adds a user and a token row by hand in the dedicated
database. Generate a random 64-character hex token in your password manager and keep it only there; MailBridge stores
the hash. Compute the hash with a hidden prompt so the token is never displayed, never an argument and never in your
history (`printf` is a shell built-in, so the token does not appear in a process list). Only the hash is printed:

```bash
read -rs TOKEN                                        # paste the token; nothing is echoed
printf '%s' "$TOKEN" | shasum -a 256 | cut -d' ' -f1   # prints ONLY the hash (sha256sum on Linux)
unset TOKEN
```

Insert the printed hash (do not run these statements with the token itself):

```sql
INSERT INTO users(user_id, email) VALUES ('user-1', 'you@example.com');
INSERT INTO mcp_tokens(token_hash, user_id, label) VALUES ('<the hash>', 'user-1', 'local testing');
```

### Connect a mailbox (local onboarding)

Onboarding connects the caller's **own** mailbox, read-only by default. It is a three-step flow on this server: an authenticated
`POST /oauth/{gmail|m365}/start` returns a one-time launch URL, the browser opens it (it sets a binding cookie and
redirects to the provider), and the provider returns to `/oauth/{gmail|m365}/callback`. Use the same browser for the
launch URL and the whole consent. The binding cookie is `Secure`: use Chrome or Firefox for `http://localhost` runs;
Safari may refuse it (not verified).

Pass the existing bearer token without putting it in a command line, shell history or log: read it silently into a
shell variable and give it to `curl` on standard input (`printf` is a shell built-in, so the token never appears in a
process list). Do not `export` it, and do not use `curl -v`, `set -x` or a tool that records the request.

```bash
PUBLIC_URL=http://localhost:8080      # the value of PUBLIC_URL in .env
read -rs TOKEN                        # paste the existing bearer token; nothing is echoed
printf 'Authorization: Bearer %s\n' "$TOKEN" |
  curl -sS -X POST -H @- "$PUBLIC_URL/oauth/gmail/start" | jq -r .launch_url
```

For Microsoft 365 add the **tenant (directory) ID** of the mailbox's organisation as a GUID. `common`, `organizations`,
`consumers` and domain names are refused:

```bash
printf 'Authorization: Bearer %s\n' "$TOKEN" |
  curl -sS -X POST -H @- -H 'Content-Type: application/json' \
    -d '{"tenant":"00000000-0000-0000-0000-000000000000"}' "$PUBLIC_URL/oauth/m365/start" | jq -r .launch_url
unset TOKEN
```

**The launch URL is a credential for two minutes.** It carries a single-use ticket that lets whoever opens it first start
a consent flow for your user. Print it only to your own terminal and open it yourself right away. Do not paste it into
chat, tickets, shared notes or logs, do not redirect it to a file, and do not run it through a link previewer. After the
provider has redirected you back, the page says "Mailbox connected" and the callback URL (it carries a one-time code) is
spent and should not be shared either. A failed or expired attempt only needs a new `start`.

Connecting the same address again reconnects the existing account: id, label, send policy and recipient rules stay, the
credentials, status and verified grants are replaced. New accounts are `draft_only`. Verify with the `list_accounts` tool; a mailbox
whose refresh token was rejected shows `status: "reauth_required"` and is reconnected the same way.

### Write consent

Apply all migrations through 008 before starting the server, including when Telegram is off. Connect the mailbox normally, then repeat the authenticated `POST /oauth/{provider}/start` with the existing `account_id` and `write_access` set to `"draft"`, `"send"` or `"organize"` in the JSON body. Include the same tenant GUID for Microsoft. Complete the new browser consent with the same mailbox. A successful read-only reconnect clears all local write grants. Draft consent removes send access. Organization consent is independent and survives other write consents only when the provider still verifies it. Send consent grants both `draft` and `send`. The send policy survives reconnects. `list_accounts` shows that policy and mailbox status but omits grants.

Gmail adds `gmail.compose`, which also permits sending at Google. MailBridge grants local send access only when explicitly requested. Microsoft requests `Mail.ReadWrite` in place of `Mail.Read` and adds `Mail.Send` for sending. The callback verifies granted scopes and immutable mailbox identity. Refresh can only reduce write access. Missing scope evidence on refresh clears write grants.

The operator controls `accounts.send_policy` separately. OAuth and MCP never switch it to `confirm`. A mailbox with draft consent can use `create_draft` while Telegram is off.

### Organization and new mail (optional)

Apply migration 008 even with both features off. Existing SQL tokens keep their scopes. Enable `ORGANIZE_ENABLED=true` to list folders with `read`. Changes require `organize`, mailbox policy and explicit consent. Gmail adds the broad `gmail.modify` scope and Microsoft uses `Mail.ReadWrite`. Changes run immediately without Telegram approval. Never repeat an uncertain change.

Enable `NOTIFICATIONS_ENABLED=true` for inbox polling, then opt in per mailbox with `notify` and `read`. Push and generic private Telegram notices are separate options. See [operator setup, retention and recovery](docs/mail-foundation.md) and [tool arguments](docs/tools.md). P4 has synthetic coverage only.

### Telegram approvals (optional)

1. Follow [Telegram setup and private binding](docs/telegram.md#operator-setup) to configure a dedicated bot, HTTPS webhook and one-time owner code. The endpoint returns 404 by default. MailBridge never registers the webhook or polls Telegram.
2. After verifying the owner and mailbox, the operator can set `accounts.send_policy` to `confirm` for that exact `user_id` and `account_id` in the dedicated database. Leave `granted_capabilities` to OAuth. Restore `draft_only` to block new send requests.
3. Call `send_draft` with the account and draft IDs. Success means pending for up to ten minutes. Review the full draft in the mailbox, including Bcc and attachments, then approve or reject in Telegram. Telegram receives a limited summary. Avoid editing during approval, especially on Graph.

See [write tool behavior](docs/tools.md#writing-mail) and [approval recovery](docs/approval-foundation.md#core-integration-and-recovery). Check Sent before taking further action on an unconfirmed submission. MailBridge never automatically retries mail submission.

### OAuth apps

You need your own provider apps; MailBridge never ships shared credentials. Initial onboarding asks for **read-only** scopes.

- **Microsoft 365:** register an app in Microsoft Entra ID with a **Web** redirect URI `<PUBLIC_URL>/oauth/m365/callback`
  and a client secret. Delegated permissions: `Mail.Read`, `User.Read`, `offline_access`. Tenants can require admin
  consent. The app must be allowed in the tenant you pass to `start` (a multi-tenant app, or a single-tenant app
  registered in that tenant). Shared mailboxes are not onboarded (no `Mail.Read.Shared`).
- **Gmail:** create an OAuth client of type *Web application* in Google Cloud with redirect URI
  `<PUBLIC_URL>/oauth/gmail/callback`. Scopes: `gmail.readonly` (and `openid` for the identity lookup). While the consent
  screen is in *Testing* status, add your account as a test user; per Google's documentation, refresh tokens issued in that state last
  seven days, after which the mailbox must be reconnected. Public use requires Google's verification of the restricted
  scope.

`PUBLIC_URL` must be an `https://` origin without a path (plain `http` only for `localhost`); otherwise the OAuth routes
are disabled and the server logs one warning.

### Attachment download links (optional, off by default)

`get_attachment` has three modes. `text` and `base64` return the content in the tool result. `link` uploads the file to a
private S3-compatible bucket and returns a presigned URL. **Link mode is disabled unless you set
`ATTACHMENT_LINKS_ENABLED=true`.** Any S3 settings left over from earlier versions or compose files are ignored while it
is off, and a value other than `true` or `false` stops the server from starting.

When enabled, all of these are required and none has a default: `S3_ENDPOINT` (an `https://` origin without path, for
example `https://s3.<region>.amazonaws.com`), `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`. Optional:
`ATTACHMENT_LINK_TTL_SECONDS` (1 to 900, default 300) and `S3_FORCE_PATH_STYLE`. MailBridge does not read `AWS_*`
variables, profiles or instance credentials for this, and a Cloudflare R2 endpoint is refused. An incomplete or invalid
setting stops the start with an error that names the setting, never its value.

Bucket requirements (yours to configure; MailBridge cannot check them):

- **Expire the objects.** The link expires after at most 15 minutes, but the uploaded **file stays in the bucket until
  something deletes it**. MailBridge removes an object only when a request fails after the upload. Add a lifecycle rule
  that expires everything under `attachments/` (the shortest S3 setting is one day; shorter is better where supported),
  and, if versioning is on, expire noncurrent versions and delete markers too. Without this rule attachments persist
  indefinitely.
- **Private.** Block all public access, use a bucket policy that grants nothing to anyone else, turn on default
  encryption, and do not put a CDN or public website in front of it. The presigned link is the only way in.
- **Minimum permissions.** A dedicated key (or role) that can only `s3:PutObject` and `s3:GetObject` on
  `arn:aws:s3:::<bucket>/attachments/*`. Add `s3:DeleteObject` on the same resource if you want the best-effort cleanup;
  no list or bucket-level permission is needed. Do not reuse a key that has other access.
- **What is stored.** Objects are written as `application/octet-stream` with `Content-Disposition: attachment`, no file
  name and no metadata, under `attachments/<user scope>/<account scope>/<random>`; the scopes are salted hashes, not ids.

Remember that an attachment is untrusted content from the email's sender and, once uploaded, is mail content in your
bucket: treat the bucket with the same care as the mailbox.

### Limits

| Mode | Behaviour |
| --- | --- |
| `text` | Allow-listed UTF-8 text types only (plain text, CSV, TSV, Markdown, HTML and XML as source, JSON, calendar, vCard). Downloads up to 2,000,000 bytes (larger is `too_large`), returns at most `max_bytes` UTF-8 bytes (default 200,000) and sets `truncated`. |
| `base64` | The whole file, strictly at most `max_bytes` (1 to 2,000,000, default 200,000), else `too_large`. The result grows by about one third and enters the model's context: prefer `text` or `link` for large files. |
| `link` | Only when enabled. Strictly at most `max_bytes` (same range), uploaded privately, link valid for the configured lifetime (at most 900 seconds). |

### Known limitations

- Microsoft Graph can list a larger attachment size in `get_message` than the decoded file size.
  Use `get_attachment.size_bytes` for the actual file size.
- Draft, send and Telegram tests use simulated providers. Graph has a residual edit race between final version check and submission.
- One own mailbox per onboarding; no shared mailboxes through onboarding. IMAP requires separate operator provisioning.
- Public mode requires an external issuer. Private SQL tokens have no management CLI.
- Google refresh tokens in *Testing* status expire after seven days; tenants can revoke or restrict consent at any time.
  Then `auth_expired` is returned and the mailbox has to be reconnected.
- Link mode needs an HTTPS S3-compatible service. The bundled `minio` service is plain HTTP and cannot be used for it.

## Roadmap

| Phase | Scope |
| --- | --- |
| P0 | Read path: search, get message, get attachment for M365 and Gmail; onboarding; file store with text extraction |
| P1 | Write path: drafts, send with Telegram approval, audit, rate limits |
| P2 | IMAP/SMTP adapter, OCR for scanned attachments |
| P3 | [Federated MCP access, optional signup and quotas](docs/self-hosting.md) with synthetic verification |
| P4 | [Opt-in notifications and organization](docs/mail-foundation.md) with synthetic verification |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md) — please do not open public issues for vulnerabilities.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network service, you must make your changes available to its users.
