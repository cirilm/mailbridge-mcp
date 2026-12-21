# Restricted initial MailBridge creation

This is an offline preparation kit for a Linux administrator. Nothing installs itself.
Installation, identity provisioning, production access, each stage and any recovery
require separate authorization. The wrapper has no upgrade or cleanup operation.

## Prepare and review offline

Use Node 22+ on a trusted workstation. Follow the renderer README for the approved
non-secret inputs, image verification, isolated smoke tests and recovery rehearsal.
Use a fresh private destination outside the checkout.

```sh
node --test deploy/access/checks.mjs
node deploy/render.mjs "$INPUT_JSON" > "$OUTPUT_JSON" &&
node deploy/access/split.mjs "$OUTPUT_JSON" "$NEW_DIRECTORY"
```

The tests use disposable local copies and a fake kubectl. The contract test requires
the release's sibling `deploy/render.mjs` and fails if absent. The synthetic fixture freezes all 15
objects, including order, labels, commands, selectors, security contexts and references.
Only the documented image digests, pull flag, peer labels and entrypoint
can vary. Never deploy the synthetic fixture. Review fixture changes independently.
Discard incomplete output on error. Each JSONL line is the exact stdin of one create.

An administrator must independently regenerate or compare **every output byte**
against the approved release, inspect semantics, verify SHA256SUMS independently
and record its SHA-256 through a trusted channel. Checksums supplied alongside
untrusted data prove no provenance. Only the pinned files are trusted on the server.
The wrapper checks integrity and inventory consistency, without reimplementing
the offline validator. Never run checkout code as root or accept caller uploads.

## Administrator installation checklist

1. Confirm the production API endpoint, CA, context `mailbridge-production` and
   dedicated namespace `mailbridge-mcp`. Provision a dedicated short-lived identity with only
   namespaced **list and create** on core services, persistentvolumeclaims and
   configmaps, apps deployments, batch cronjobs, and networking.k8s.io networkpolicies
   and ingresses. Allow standard API discovery and schema access only as required.
   No Secrets, RBAC, Pods, logs, exec, impersonation, updates, deletes or other
   grants. Check effective inherited rights. Never give the caller this identity.
   Kubernetes RBAC cannot constrain create by name or enforce list filters.
   Workload creation can indirectly access namespace Secrets. Enforce restricted
   Pod Security Admission, exclude unrelated workloads and Secrets, and verify
   the separately provisioned default-deny policies and Traefik HTTP-01 solver
   exception described in the [renderer checklist](../README.md#provision-separately).
   Stop if isolation is uncertain.
2. Obtain a compatible standalone kubectl binary for the server architecture
   from a trusted release source. Verify its provenance and SHA-256 against an
   independently authenticated release digest. Keep the verified regular file in
   root-controlled staging. Leave the shared `/usr/local/bin/kubectl` symlink and
   its target unchanged. On a disposable equivalent system verify trusted system
   Python 3.9+ with isolated mode, the selected client, strict server field
   validation, dry-run support, API discovery and templates.
   Use a self-contained kubeconfig with no exec, plugins, external files or proxy.
   Keep the installation, parent directories and dependencies root-controlled,
   without symlinks, writable ACLs, other writers or caller access to credentials.
3. Install reviewed `mailbridge-deploy` as root:root mode 0755 in
   `/usr/local/sbin/`. Create fresh local `/etc/mailbridge-deploy` root:root 0700,
   also the private kubectl home. As administrator, set `VERIFIED_KUBECTL` to
   the absolute path of the verified standalone file and install a private copy.

   ```sh
   install -o root -g root -m 0700 -- "$VERIFIED_KUBECTL" /etc/mailbridge-deploy/kubectl
   ```

   Confirm the installed SHA-256 matches the authenticated digest and the copy
   is a root:root regular file with one link and mode exactly 0700. The wrapper
   uses only this path. Install `kubeconfig`, `bootstrap.jsonl`, `app.jsonl`,
   `ingress.jsonl`, `SHA256SUMS` and an empty regular `lock` there as single-link
   root:root 0600 files. Verify installed bytes and ownership. Never replace the lock
   or edit files during operation. Coordinate administrator actions under the same
   exclusive flock. Keep cache and diagnostics private.
4. Check sudo policy for conflicting grants, environment preservation and input/output
   logging. Validate the reviewed fragment with visudo, install as root:root 0440
   under `/etc/sudoers.d/mailbridge-deploy` (no dot), then validate the entire policy.
   Verify exactly seven invocation forms and no alternate privileged access.
   Run from a trusted directory. Remove the grant and retire credentials after use.
   Once all invocations have ended, remove the private copy under the exclusive
   lock at retirement. Leave the shared client and its target untouched.

## Operating gates

The caller can use `sudo -n /usr/local/sbin/mailbridge-deploy status`, or replace
`status` with `dry-run bootstrap`, `create bootstrap`, `dry-run app`, `create app`,
`dry-run ingress` or `create ingress`. Status counts recognized, instance-labelled
objects with ready Deployments. It does not certify health or ownership.
Dry-run contacts production and requires release approval. Privately inspect
admission results separately. The wrapper suppresses all kubectl diagnostics.

Before **each** stage an administrator must recheck the full release gates in the
renderer README, current state, prior object identities and drift, and neighbor
health. Freeze competing changes. Automated checks cover fixed names and instance
labels in the seven kinds, prior receipts and Deployment readiness. The host check
examines only `mailbridge-mcp` Ingress rules, default backends and TLS hosts,
including `mailbridge.outlog.eu` and `*.outlog.eu`. Have the administrator manually
check for collisions across namespaces and route types before each stage.
Verify DNS, issuer, certificate and
TLS Secret ownership or absence, wildcard/default routing, admission mutations,
service accounts, Pod selectors, additive policies, CNI enforcement, capacity,
fresh encrypted same-disk storage, automatic unlock and Mac key escrow, backup
retention and all project Secrets. Confirm both PVCs match the fixed PV names,
classes and capacities in the renderer checklist.
Never alter another project to clear a conflict.

- **bootstrap** creates four policies, two claims, bootstrap SQL ConfigMap and the
  PostgreSQL and Valkey Services and Deployments. Verify binding behavior, database
  initialization, authentication, persistence and isolation. A backup claim may
  await its first consumer.
- **app** creates the backup CronJob, app Service and Deployment. Migration runs
  at startup. Verify schema, readiness, backup and restore, and private operations.
- **ingress** creates only the exact Telegram webhook route. Verify TLS, negative
  path and authentication tests and neighboring services before enabling delivery.

After successful dry-run and explicit stage approval, the administrator exclusively
creates a fresh root-only 0600 `authorized-stage` in the private directory under
the lock. Its exact contents are the stage name, one ASCII space, the independently
recorded lowercase 64-hex SHA-256 of SHA256SUMS and one LF. Never preauthorize
multiple stages. Remove unused permission promptly. A valid create invocation
consumes the permit only after acquiring the lock, passing directory, lock and
permit trust checks, and reading the permit. An unsafe permit remains in place.
The administrator must remove it manually under the lock before reauthorizing.
Once consumed, the permit stays spent even on stage mismatch, failed bundle
integrity check, preflight or API error. Creation repeats strict server dry-run for every object
before any create. Each successful stage writes a private digest receipt.

Creation is sequential and non-atomic. Concurrent changes, admission or interruption
can leave partial state. On any failure stop, revoke access, reconcile privately
against the approved inventory, preserve data and seek a separate recovery decision.
Never reset receipts, reauthorize blindly or use this mechanism for rollback.
