# MailBridge MCP

One MCP server for all your mailboxes. Lets any MCP client (Claude, agents, internal tools) read, search, draft and send email across **Microsoft 365** (including shared mailboxes), **Gmail** and **any IMAP/SMTP** server.

> Status: early development. Not ready for production use.

## Why

Existing MCP mail connectors cover one provider and one account. MailBridge gives one tool surface, one message model and one place to enforce send rules, across every mailbox a user owns.

## Key principles

- **Draft first.** New accounts are `draft_only`: the agent writes drafts, you send them from your own mail app. There is no direct-send mode.
- **Human approval.** Accounts switched to `confirm` can send a draft only after one-tap approval in Telegram, and only if the draft is unchanged.
- **Untrusted content.** Every message and attachment is returned marked `untrusted: true`; send rules are enforced server-side, never by the client.
- **No secrets in logs.** Mailbox credentials are encrypted per account (AES-256-GCM); message bodies are never logged or stored.
- **Free and open.** AGPL-3.0, built only on OSI-licensed dependencies.

## Architecture

```
MCP clients ──MCP (streamable HTTP, OAuth 2.1)──▶ Mail service (TypeScript)
                                                   ├─ M365 adapter   (msal-node + Microsoft Graph)
                                                   ├─ Gmail adapter  (googleapis)
                                                   └─ IMAP adapter   (imapflow + nodemailer)
                                                  Postgres · Redis/Valkey · S3-compatible file store · Telegram bot
```

See [docs/architecture.md](docs/architecture.md) for the full design and [docs/tools.md](docs/tools.md) for the MCP tool catalog.

## Quick start (development)

Requirements: Node.js 22+, Docker.

```bash
git clone <repo-url> mailbridge-mcp && cd mailbridge-mcp
cp .env.example .env            # fill in OAuth app IDs and a 32-byte master key
docker compose up -d postgres valkey minio
npm install
npm run migrate
npm run dev                     # MCP endpoint on http://localhost:8080/mcp
```

Generate a master key: `openssl rand -base64 32`

### OAuth apps

You need your own provider apps; MailBridge never ships shared credentials.

- **Microsoft 365:** register a multi-tenant app in Microsoft Entra ID. Delegated scopes: `Mail.ReadWrite`, `Mail.Send`, `offline_access`, plus `Mail.ReadWrite.Shared` and `Mail.Send.Shared` for shared mailboxes. Redirect URI: `<PUBLIC_URL>/oauth/m365/callback`.
- **Gmail:** create an OAuth client in Google Cloud. Scopes: `gmail.modify`, `gmail.send`. Redirect URI: `<PUBLIC_URL>/oauth/gmail/callback`. Public use requires Google verification of restricted scopes.

## Roadmap

| Phase | Scope |
| --- | --- |
| P0 | Read path: search, get message, get attachment for M365 and Gmail; onboarding; file store with text extraction |
| P1 | Write path: drafts, send with Telegram approval, audit, rate limits |
| P2 | IMAP/SMTP adapter, OCR for scanned attachments |
| P3 | Public instance: sign-up, OAuth 2.1 for MCP clients, quotas, self-hosting guide |
| P4 | New-mail notifications, folders/labels, move/archive |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md) — please do not open public issues for vulnerabilities.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network service, you must make your changes available to its users.
