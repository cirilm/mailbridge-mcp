# Mailbridge production deployment

This renders a namespaced Kubernetes List for `outlog`. The only public application route is
`https://mailbridge.outlog.eu/telegram/webhook`. MCP, health, signup and OAuth callbacks
are inaccessible publicly. Browser OAuth onboarding will not work through this ingress.
Private mode retains SQL bearer authentication. No other client is granted ingress.
One replica and Recreate mean downtime during upgrades. Valkey is ephemeral.

## Render offline

Use Node 22+ (install locked dev dependencies for tests) and a JSON object outside the checkout. Supply every field below and no secrets.

| JSON field | Required value |
| --- | --- |
| `app`, `postgres`, `valkey` | Each a `sha256:` digest with 64 lowercase hex characters for ghcr.io/cirilm/mailbridge-mcp, docker.io/library/postgres (17 Bookworm), docker.io/valkey/valkey (Debian), respectively |
| `dataClass`, `backupClass` | Verified encrypted RWO storage class names supporting fsGroup and independent volumes |
| `dataSize`, `backupSize` | Positive whole Gi quantities such as `20Gi`. Allow for growth and at least 15 full archives |
| `entrypoint` | Verified Traefik HTTPS entrypoint name |
| `traefik`, `dns` | Each an object with string fields `namespace`, `key`, `value` matching only the respective controller or resolver pods by one label |
| `privateRegistry` | Boolean, true requires the registry Secret below |

```sh
npm test -- deploy/render.test.mjs
node deploy/render.mjs "$INPUT_JSON" > "$OUTPUT_JSON"
```

Check exit status before using output. Tests cover generated fields and backup logic.
Syntax checks cannot verify image contents, admission, actual storage or peer identities.

## Provision separately

Use the approved secret manager to supply these project-only Secrets in outlog.
Never pass credentials through argv, shell history, manifests, traces, tickets or logs.

- `mailbridge-mcp-postgres` holds independent random `POSTGRES_PASSWORD` (admin) and
  `MAILBRIDGE_PASSWORD` (non-superuser database owner). Bootstrap runs once on empty storage.
  Updating the Secret alone cannot rotate database passwords.
- `mailbridge-mcp-app` holds `DATABASE_URL` for user and database `mailbridge` at
  `mailbridge-mcp-postgres` port 5432 and `REDIS_URL` for the authenticated default
  user at `mailbridge-mcp-valkey` port 6379. Percent-encode credentials.
- `mailbridge-mcp-valkey` holds a random `VALKEYCLI_AUTH` matching that cache password
  and `users.acl` with exactly one default user, enabled, reset first, password set by
  SHA-256 hash prefixed with #, all keys and required commands allowed. Deny administrative
  and dangerous commands. Verify the client can initialize, ping and execute its operations.
- `mailbridge-mcp-master` holds `MASTER_KEY`, 32 random bytes encoded as base64.
  Escrow the matching key version separately from dumps and the cluster. Losing it
  makes encrypted records unusable. Never regenerate it during restore.
- `mailbridge-mcp-telegram` holds `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`
  without @ and `TELEGRAM_WEBHOOK_SECRET` (32–256 random URL-safe alphanumeric,
  underscore or hyphen characters).
- For private GHCR pulls provision `mailbridge-mcp-registry` of type
  `kubernetes.io/dockerconfigjson` with read-only package access.

## Release gates and order

1. Release owner verifies approval, target, resource names, label ownership, capacity,
   storage recovery guarantees, DNS, issuer, class and TLS entrypoint. Check for conflicting
   routes, injected sidecars, additive network policies and other pods matching selectors.
   Confirm CNI enforcement including Service translation, DNS, probes and source labels.
   HTTPS egress allows public IPv4 TCP 443 beyond Telegram. Verify excluded ranges
   cover internal networks. Require trusted or encrypted pod transport for DB and cache.
   Stop if these assumptions fail.
2. Verify provenance, architecture and versions for all three digests. Smoke-test those
   exact images in an isolated disposable environment with synthetic data, no real bot
   or external delivery, restricted admission and the rendered security settings.
   Confirm UID/GID 999 for PostgreSQL and Valkey, 1000 for Node, writable mounts,
   clean PG initialization and restart preserving data. Verify anonymous cache PING
   fails and authenticated PING succeeds. Check compiled SQL assets, run migration
   twice and verify schema_migrations against the bundled files. Start Node and check
   /healthz, webhook rejection, dump and restore. Remove disposable resources afterward.
3. Before any authorized release, use namespaced server dry-run and inspect the resulting
   changes privately. Apply only reviewed objects in stages, without pruning. Start with
   policies, claims, bootstrap ConfigMap, internal Services and dependency Deployments.
   Verify readiness, authentication and isolation from unrelated pods. For upgrades
   quiesce the app first, take and verify a fresh backup before migration and keep the
   previous render. Apply the backup schedule and app, check init exit status, rollout,
   database and cache operations. /healthz alone reports HTTP availability.
4. Apply ingress last. Verify a trusted certificate, HTTP cannot reach the backend,
   unauthenticated JSON POST returns 401, and suffixes, /healthz, /mcp and OAuth
   paths cannot reach the application. Register setWebhook via a trusted client that
   suppresses URL, headers, body and errors from logs. Supply the exact HTTPS URL and
   matching secret_token. Verify delivery privately and check neighboring service health.
   On failure halt delivery, isolate the app and revert only compatible project workloads.
   A Deployment rollback cannot undo SQL changes.

## Recovery

At 02:23 UTC daily a non-overlapping job dumps only mailbridge to its own PVC,
reads the archive with pg_restore and atomically publishes it. The job keeps 14 successful
archives. Alert on job failure, capacity pressure or no success in 26 hours. Confirm
retention approval and an independent encrypted recovery copy before production.
A PVC alone does not cover cluster loss. Rehearse restores regularly.

Suspend scheduling, wait for active jobs and stop app writes. Preserve original volumes.
Use a separately approved isolated PostgreSQL 17 recovery instance with the same owner
and a fresh empty mailbridge database. Mount the selected archive read-only in a restricted
recovery job with only recovery DB access. Inject libpq settings securely and run
`pg_restore --exit-on-error --single-transaction --no-owner --no-acl -d mailbridge "$ARCHIVE"`
as mailbridge with diagnostics kept private. Verify schema history, counts and decryption
using the escrowed key, with delivery disabled. Review pending approvals for replay.
After approval switch to the recovered storage with the original instance stopped,
start with an empty cache, recheck migrations and dependencies, then resume scheduling
and delivery. Preserve the previous data until recovery is accepted.
