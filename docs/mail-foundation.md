# Mail organization and notification integration

Migration 008 is required. No MCP handlers, worker or webhook routes are installed by this foundation. All feature flags default to false.

## B · Provider adapters

Implement `OrganizationAdapter` in `src/adapters/organization.ts` in new files. Use the existing opaque IDs and the exact account instance. Return only safe, validated destinations. Refuse trash, delete, junk, spam, unsafe aliases and arbitrary system label changes. Validate each destination again before mutation. Gmail label edits use `modify_labels`. Archive is a separate action.

Check own mailbox, healthy status, policy and grant. IMAP must use the existing trusted provision and `authorize(..., "organize")`. Provisioning with `--organize` is separate from drafting. Require MOVE and UIDPLUS and a native single UID MOVE with verified COPYUID matching the selected source UID, destination and validity. See `NativeMove`. Disable moves if the library could emulate them with COPY/EXPUNGE. Graph returns the new ID. Any uncertain dispatch or missing rebound ID yields `unknown`. Never retry. Use `rejected` only for proven non-execution.

## C · Notification engine

Implement `NotificationSource` against `NotificationRepository` in `src/db/notifications.ts` using new files. Claim bounded batches and finish within the two-minute lease. Re-fetch provider state under the job owner using Gmail history, Graph delta or IMAP UIDNEXT with UIDVALIDITY. Baseline silently on first sync or reset. Only store opaque IDs (1024 bytes each, 500 per page) and cursors (16384 bytes). Validate Graph continuation origins before use. Never persist credentials, mail content or push payloads. Complete with a page or null on error. Use `more` for continuation. Concurrent hints survive completion. Dedup lasts seven days. Call `prune` periodically.

Verify push envelopes before waking. Gmail uses the configured topic, subscription, audience and service account. Pass the actual watch expiration to `watch`. A verified address hint wakes all active matching watches. Graph uses independent random client state and URL validation nonce (at least 32 characters each). Call `prepareGraph` before creation, check `pendingGraph` before echoing validation, then `bindGraph` with trusted tenant, resource, subscription ID, state and actual expiry. Renew via `renewGraph`. Pass the exact binding to `wakeGraph`. Push never supplies cursor state or message IDs.

Opt-out removes events and mappings. Use `claimCleanup` and `finishCleanup` for mapped subscriptions, with fresh scoped credentials. Avoid stopping a shared Gmail watch while any matching opt-in remains. Recheck before remote work. If creation succeeds but binding loses its lease or opt-in, clean up immediately where safe. Unreachable or orphaned subscriptions expire remotely. Tombstones survive deletion without credentials.

## D · Integration

Use validated config from `src/config.ts`. Gate `list_folders` (read), `move_message`, `archive_message`, `modify_labels` (organize) on ORGANIZE_ENABLED. Account policy is `accounts.organize_enabled`. OAuth organize requires connect plus organize, policy and explicit consent. Resolve credentials before calling `OrganizationStore.begin` in `src/db/mail-access.ts` so refresh can narrow grants. Pass the authenticated Grant and check the returned account matches the credential target. Dispatch once after commit. Always call `finish` with the returned account and attempt. Pending and unknown block further mutations on that message until manual reconciliation. No Telegram approval. Charge folder reads separately.

Gate `enable_notifications`, `disable_notifications`, `list_notifications` (notify plus read) on NOTIFICATIONS_ENABLED. Construct both stores with the correct enabled flag, IMAP_ENABLED and tool quota (default 30 per user/tool/minute). Notification options take NOTIFICATION_POLL_SECONDS, NOTIFICATION_BATCH, GOOGLE_PUBSUB_ENABLED and MICROSOFT_WEBHOOK_ENABLED. Compare string flags strictly to "true". Configure Telegram only by separate explicit consent. After each sync call `takeAlert` if Telegram delivery is enabled. Send only a generic new-mail notice to the returned bound chat, then record `alertOutcome`. No labels, addresses, IDs or content. Run polling independently of Telegram. Add route caps, safe error handling and operator documentation.
