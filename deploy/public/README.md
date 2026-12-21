# Public read-only rollout

Offline renderer for an existing [private installation](../README.md) in the dedicated
`mailbridge-mcp` namespace. Only an authorized operator can perform a rollout. The
bootstrap wrapper remains create-only and cannot install this overlay. Keep the
Telegram Ingress as the sole certificate owner. New routes reuse `mailbridge-mcp-tls`.
No changes to shared Traefik, DNS, cert-manager, CRDs, RBAC or network policies.

## Before rendering

- Verify the pinned release implements and enforces `READ_ONLY_MODE=true`,
  `TRUSTED_PROXY_HOPS=1` and `RESTRICT_M365_MAILBOX_TENANTS=true`. Run the overlay test
  against the integrated release and verify the 256 KiB MCP request limit in the app.
  Confirm Telegram compatibility and drain pending write approvals before switching.
- Configure a managed external issuer following the [identity contract](../../docs/self-hosting.md).
  Require verified Google or allowed organizational Microsoft sign-in, verified email
  on signup and immutable signed provider claims on both tokens. Check identical
  subjects across clients, exact discovery issuer, HTTPS JWKS and rotation. Use PKCE,
  audience `https://mailbridge.outlog.eu/mcp` and only `read connect` access scopes.
  Disable other grants at the issuer. Public mode disables SQL bearer access.
- Register exact HTTPS redirects on `mailbridge.outlog.eu` at `/signup/callback`,
  `/oauth/gmail/callback` and `/oauth/m365/callback` for their respective clients.
  Complete Google's restricted-scope verification for `gmail.readonly` and any required
  security assessment before opening access. Confirm Microsoft delegated Mail.Read,
  User.Read and offline_access consent. Require tenant checks at mailbox connection too.
  Verify read-only reconnect clears stored write/organize grants. Revoke broader
  provider consent separately and review existing connections before admitting users.
- Have the operator provision only the six matching keys in Secret `mailbridge-mcp-oauth`
  (`SIGNUP`, `GOOGLE`, `M365` each with `_CLIENT_ID` and `_CLIENT_SECRET`).
  Keep values out of renderer inputs, output and logs.
- Confirm the existing controller supports Exact paths, Kubernetes CRD middleware
  and the HTTPS entrypoint. Check for route conflicts, certificate validity and
  app isolation to Traefik. Verify direct client source addresses from two networks,
  no trusted incoming forwarded headers, and exactly one sanitized proxy hop to
  the app. Ensure access logs and traces omit queries, headers, cookies, bodies
  and redirect locations. Stop on any uncertainty. Both rate and concurrency limits group by remote address
  with an empty IP strategy and no forwarded depth override.
  Edge limits are local to each controller instance. Check effective aggregate
  load and timeout budgets, including long-lived MCP streams.

## Render and review

Use Node 22+ and one private, non-secret JSON file outside the checkout.
All fields are required. No extra fields are accepted.

| Field | Value |
| --- | --- |
| `base` | Exact previous private renderer input, including current app digest |
| `newApp` | Different release digest, `sha256:` and 64 lowercase hex characters |
| `issuer` | Exact HTTPS issuer on another lowercase DNS host, standard port, optional simple realm path |
| `tenants` | Array containing exactly one organizational Microsoft tenant UUID |
| `QUOTA_PER_MINUTE`, `PREAUTH_PER_MINUTE`, `SIGNUP_PER_MINUTE` | Positive integers capped at 60, 120 and 10 respectively for initial rollout |
| `realClientIp`, `noTrustedForwardedHeaders`, `safeAccessLogs` | Boolean true only after verifying each prerequisite |

```sh
set -eu
umask 077
npm test -- deploy/public/render.test.mjs deploy/render.test.mjs
node deploy/public/render.mjs "$INPUT_JSON" patch > "$PATCH_JSON"
node deploy/public/render.mjs "$INPUT_JSON" additions > "$ADDITIONS_JSON"
```

Check exit status and inspect both outputs. The JSON Patch tests Deployment name,
namespace, app and migration names, old images and environment lists. It changes
both images and the app environment only. The List contains 11 Middlewares and
four Ingresses with 11 Exact paths. Rate and concurrency limits apply first.
Discovery, signup and OAuth also buffer requests to enforce body limits. Leave
`/mcp` unbuffered for server-sent events (SSE). Verify streaming through the proxy
and confirm the app rejects MCP requests over 256 KiB before expanding access.

## Operator sequence after separate rollout approval

1. Verify context, namespace, ownership and absence of every addition. Compare the
   entire live pod template against the private render, including envFrom, commands,
   sidecars and pull configuration. Stop on drift. Securely save the private revision
   and verify a fresh restorable database backup, master key recovery and backward
   schema compatibility. Schedule downtime for Recreate and the migration init.
2. Run server dry-runs first. Review admission output and stop on conflicts or
   unexpected mutations. Never remove patch guards or force ownership.

   ```sh
   kubectl -n mailbridge-mcp patch deployment mailbridge-mcp-app --type=json --patch-file="$PATCH_JSON" --dry-run=server
   kubectl -n mailbridge-mcp create -f "$ADDITIONS_JSON" --dry-run=server
   ```

3. Keep issuer access restricted to test users. Apply the guarded patch, wait for
   readiness and verify Telegram. Create only the List's Middleware items first,
   verify controller acceptance, then create Ingresses individually in discovery,
   MCP, signup and OAuth order. Record successfully created names. Check TLS,
   metadata scopes, 401 challenges, rejection of SQL tokens, 429 and 413 responses,
   signup, both read-only connections and denied writes before expanding access.
   Confirm health and unrelated paths stay private and shared traffic stays healthy.
4. Pause expansion at 80% of any memory, connection, disk or Valkey budget, or
   sustained CPU above 80% for five minutes. Stop immediately on eviction, failed
   backup, readiness loss, persistent 5xx, unsafe logging or isolation failures.
5. For rollback, suspend issuer access and withdraw only newly created Ingresses
   first. Verify closure before removing their Middleware. Restore the saved private
   pod template after checking image and schema compatibility. Verify readiness,
   Telegram, private authentication and certificate ownership. Keep backups and
   Secrets. Database restore requires separate review of post-backup writes.
