# Self-hosting MailBridge

Use Node.js 22 or later, dedicated PostgreSQL and a private Valkey or Redis instance with GETDEL and Lua support. Follow the [quick start](../README.md#quick-start-development) for dependency installation and credential encryption. Keep configuration out of version control. Back up the database and master key separately. Apply migrations 001 through 008 in order with `npm run migrate` before starting any replica. Run `npm run build` then `npm start` with the same environment. Check `/healthz` for liveness and test authentication separately.

## Choose a mode

- **Private** is the default. Keep the listener private. Use [SQL bearer provisioning](../README.md#users-and-mcp-tokens) and an HTTPS origin or HTTP loopback for local mailbox callbacks. Omit federation settings. The `mcp_tokens.scopes` text array defaults to the four original scopes for compatibility. Restrict each token to the grants its client needs. Set `revoked_at` to revoke it. Use random hex tokens without dots.
- **Public** requires `AUTH_MODE=public`, a bare HTTPS `PUBLIC_URL` origin, an external HTTPS issuer, explicit provider eligibility and both request limits below. SQL bearer authentication defaults off. Set `SQL_BEARER_ENABLED=true` only if you intend to accept opaque SQL tokens alongside JWTs. Dotted credentials never fall back to SQL. Public signup defaults off.

Migration 006 leaves existing users unlinked. Email is informational and may repeat. Neither token authentication nor signup links by email. Plan access for existing owners before changing modes. Without signup, federated users need an existing immutable identity binding. A valid access token for an unknown or disabled identity returns 403. Disabling either the user or identity blocks access and pending send authorization.

## Configure the issuer

Operate a single OIDC issuer that authenticates upstream Google or Microsoft accounts and controls the verified claims. Configure OAuth authorization code with PKCE for MCP clients there. Use the same stable issuer subject for the registration client and MCP resource. Pairwise subjects that differ across clients will prevent lookup. Never populate identity claims from user-editable profile fields.

Set `OIDC_ISSUER` to the exact issuer URL. Its OpenID discovery document must return the identical issuer and an HTTPS JWKS URI. Serve signing keys with distinct key IDs. Publish a new key before using it and retain the previous key through outstanding token lifetimes. Access-token keys cache for ten minutes with a 30-second refresh cooldown. Discovery and key checks happen on demand.

Set `OIDC_PROVIDERS` to `google`, `microsoft` or `google,microsoft`. Provide settings only for selected providers. Lists are comma-separated without spaces.

| Provider | Required settings and verified claims |
| --- | --- |
| Google | Set `GOOGLE_ELIGIBILITY=all` explicitly for personal and Workspace accounts, or list exact Workspace domains such as `example.test`. Domain mode checks the signed `hd` claim, independent of email. Require `mailbridge_provider=google` and immutable `google_sub`. |
| Microsoft | Set `MICROSOFT_TENANTS` to permitted organizational tenant UUIDs. Require `mailbridge_provider=microsoft`, tenant UUID `microsoft_tid` and object UUID `microsoft_oid`. Consumer tenants are excluded. |

Emit these claims on both the signup ID token and every MCP access token. The names above are the defaults shown in `.env.example`. To rename them, use `CLAIM_PROVIDER`, `CLAIM_GOOGLE_SUB`, `CLAIM_MICROSOFT_TID` and `CLAIM_MICROSOFT_OID`. Choose distinct, nonreserved top-level names. Keep the same mapping across replicas.

Issue signed RS256 or ES256 access tokens with `typ=at+jwt`, a `kid`, exact `iss`, stable `sub`, integer `iat` and `exp`, and a single string audience equal to the canonical public origin plus `/mcp`. Lifetime is at most 600 seconds. Time checks including optional `nbf` allow five seconds of clock skew. Synchronize clocks. Send the space-separated `scope` claim described in [tool authorization](tools.md#authorization).

Clients can read protected resource metadata at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`. A 401 bearer challenge points to the latter. Configure client registration and token issuance at the external issuer. MailBridge only validates access tokens.

## Enable registration separately

Register a confidential OIDC client with the exact callback `https://bridge.example.test/signup/callback` using your public origin. Configure HTTPS authorization and token endpoints. Supply `SIGNUP_CLIENT_ID` and `SIGNUP_CLIENT_SECRET` privately. Requestable scopes must include `openid email`. The ID token must include a verified email with boolean `email_verified=true`. Configure all limits, then set `SIGNUP_ENABLED=true`.

Open `GET /signup/start` in a browser. Registration uses S256 PKCE, a nonce, five-minute single-use state and a secure browser binding. Duplicate identity registration returns 409. The completion page creates no browser login. Obtain a bearer token from the issuer to use MCP or start [mailbox consent](../README.md#connect-a-mailbox-local-onboarding). Mailbox credentials and consent are separate from federation.

## Limits and proxy operation

Use positive integers up to 9,999,999. Public mode requires the first two settings. Private mode can opt in by setting both.

| Setting | Accounting |
| --- | --- |
| `QUOTA_PER_MINUTE` | Separate PostgreSQL counter per owner and tool, including list and mailbox connect. Search across all accounts reserves one unit per attempted account together. Skipped accounts cost nothing. The entire fan-out must fit the remaining quota or no account is searched. |
| `PREAUTH_PER_MINUTE` | Shared 60-second Valkey counter per socket IP across MCP, mailbox OAuth and signup requests. Exceeding it returns 429. Counter failures fail closed. |
| `SIGNUP_PER_MINUTE` | Required for signup. Global PostgreSQL cap on verified registration attempts, including duplicate bindings. |

PostgreSQL uses fixed minute windows. Reservations survive provider failures. Cleanup runs at startup and hourly for counters older than one day. Existing write limits still apply. Draft creation and send review each reserve once in the initial transaction. Telegram approval and claim do not consume additional tool quota.

Terminate TLS at a controlled proxy and restrict direct access to the listener. MailBridge ignores forwarded IP headers, so traffic from a proxy shares its socket budget. Set a separate per-client limit at the edge, cap request sizes and timeouts, validate the public host and suppress logging of headers, query strings, cookies, bodies and redirect locations. Keep health checks separate. Test key rotation, proxy behavior, issuer claim mapping and Valkey failure handling in an isolated environment before exposure. The federation tests use synthetic issuer and counter responses.

## Optional mailbox features

Migration 008 adds independent `organize` and `notify` grants. Issue them explicitly in SQL scopes or the issuer's scope claim. Leave both flags off until the [mail operations checklist](mail-foundation.md) is complete. These tools enforce their own per-user, per-tool minute cap even in private mode (30 by default). Push also requires working Valkey counters in either mode. Disable path logging for webhook nonces at every proxy.
