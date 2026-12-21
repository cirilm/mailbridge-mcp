# Telegram approval module

[The server runtime](../src/runtime.ts) connects the Telegram approval channel to the [mail approval service](approval-foundation.md). Both use the same PostgreSQL pool with TCP keepalive. Only an authenticated webhook can submit Telegram updates. The server never installs a webhook or polls.

## Operator setup

1. Apply migrations 001 through 008 in order with `npm run migrate` in an environment containing the dedicated `DATABASE_URL`. Existing mailboxes start without write grants. Follow [write consent](../README.md#write-consent) for each own Gmail or Microsoft 365 mailbox.
2. Use a dedicated bot. Set `TELEGRAM_APPROVALS_ENABLED=true`, `TELEGRAM_BOT_TOKEN` and a separate, randomly generated `TELEGRAM_WEBHOOK_SECRET` (32–256 characters from letters, digits, `_` and `-`). Optionally set `TELEGRAM_BOT_USERNAME` without `@` to also accept `/start@name`. Leave all credentials and username empty when unused. Incomplete pairs or invalid settings fail startup. Credentials alone cannot activate the bot.
3. Set `PUBLIC_URL` to the public HTTPS origin with no path, user information, query or fragment. Terminate TLS at a trusted proxy and restrict direct access to the internal HTTP listener. Forward the exact path `/telegram/webhook`, JSON body and `X-Telegram-Bot-Api-Secret-Token` header unchanged. Disable request body, secret header and Bot API URL logging at every layer. The URL used to call the Bot API contains the bot token.
4. Start the server. With a trusted private Bot API client, manually call `setWebhook` for this bot with `url` equal to `<PUBLIC_URL>/telegram/webhook`, `secret_token` equal to the webhook secret and `allowed_updates` set to `["message","callback_query"]`. Keep secrets out of command arguments, history, browser URLs and logs. Verify registration using `getWebhookInfo`. Never insert the secret into the callback URL. The endpoint accepts POST only and checks the secret before reading JSON. Missing or incorrect secrets get 401. Disabled approvals leave the route at 404.
5. Verify the MailBridge user and the owner's Telegram account separately. Build with `npm run build`. From a private, unrecorded local terminal with only the required database configuration in the environment, run the following command.

   ```sh
   node dist/bind-telegram.js user-1
   ```

   Replace `user-1` with the existing MailBridge user ID. The CLI requires standard input and output on the same terminal. It cannot detect recording or shoulder surfing. It displays a single `/start` command for the owner to send **only to the verified bot in a private chat**. Anyone who obtains the code can claim the binding first. Never share it with an agent or put it in a ticket. Each new code replaces the previous one, expires in ten minutes and is stored only as a hash. The first valid private use spends it. Existing bindings cannot be replaced this way. There is no MCP binding tool or public issuance endpoint.
6. Confirm the connection in chat. Sending also requires the operator's per-account `confirm` policy, both verified write grants and a healthy mailbox. A legacy chat ID alone grants nothing. Before disabling the feature, finish pending reviews and remove the webhook manually. Recovery runs only while approvals are enabled.

Telegram receives the account label and address, To/Cc addresses, Bcc count, subject, attachment names, deadline and a short reference. Fields may be truncated. Bodies, Bcc addresses and attachment bytes are excluded. Review the complete draft in the mailbox. The server rechecks the content before submission. Graph has a residual race between the last check and submission. A failed or unconfirmed send requires checking Sent before further action.

## Concurrency

- A binding whose update hits the unique Telegram ID constraint runs under a savepoint, so the losing code is still spent.
- `requestApproval` sends at most one prompt per approval, across callers and replicas, and holds no pooled connection, transaction or lock while Telegram is called:
  1. A short transaction (lock and statement timeouts bound every statement) rechecks the intent and the owner's private binding under shared row locks, then inserts the approval into `telegram_prompt_claims` with `ON CONFLICT DO NOTHING RETURNING`. It commits before any network call.
  2. Only the caller that inserted the claim sends: one bounded `sendMessage` outside any transaction. The returned message must be in the owner's chat.
  3. The message is then recorded in `telegram_deliveries` (see below).
- A duplicate request returns normally when a delivery is already recorded. While the claim holder has not recorded one, the duplicate fails with `not_pending`; it neither waits nor sends.
- A claim is never released, not after a failed send and not after a timeout, because the message may exist. The core marks a pending request failed on a reported prompt error. A crash can instead leave it pending until expiry. Neither case retries the prompt. The claim is removed only with its send intent (`ON DELETE CASCADE` on the composite foreign key to `send_intents`).
- When a send finishes after the caller's bounded wait, a bounded best-effort edit removes the buttons of that late message. It gets no delivery row, so its buttons can never be honoured.
- Messages are edited only to close them; there is no interim "decision received" edit, which could overwrite a final result.
- An expired pending callback closes the intent with one statement: a conditional `pending → expired` update and the `send_draft` / `expired` audit row (`UPDATE ... RETURNING` feeding `INSERT INTO audit_log ... SELECT`). Only the writer whose update matches gets a row, so a press racing another press or the core's own expiry leaves exactly one audit row. The message is finalized from the status the database then reports.
- The webhook slot stays taken until a slow decision settles; the callback is still answered once.

## Registering the delivery

The send has happened, so the registration must end with one of two states that nothing can change afterwards: the delivery is recorded, or the claim is abandoned. There is no client-side `Promise.race` around the insert, because an insert that is abandoned by its caller can still commit later.

One dedicated short transaction (own pooled connection, server-side `lock_timeout` and `statement_timeout`, nothing awaited but PostgreSQL):

1. `SELECT ... FROM telegram_prompt_claims ... WHERE approval_id = $1 AND user_id = $2 AND abandoned_at IS NULL FOR UPDATE OF c` takes the claim row's lock. No row means the claim is abandoned (or gone with its intent): nothing is recorded.
2. `INSERT INTO telegram_deliveries ... ON CONFLICT (approval_id) DO NOTHING`. The foreign keys to `send_intents` and to the owner's binding keep the delivery matching both. The intent does not have to be live: a delivery of an intent that expired or finished meanwhile is still recorded, so the message can be closed by the final edit.
3. `COMMIT`.

Results:

| Result | What the caller does |
|---|---|
| recorded, intent live and pending | success |
| recorded, intent no longer live pending | the delivery stays; the request fails with `not_pending`. A terminal intent is closed at once (best effort); a pending one past its deadline is closed by the final edit after the core settles it |
| a different delivery is already recorded | this message is a stray: its buttons are removed; the request succeeds (idempotent) |
| claim abandoned or gone | no delivery exists or can ever be recorded: buttons removed, `delivery_not_recorded` |
| failure before `COMMIT` (lock or statement timeout, connection or constraint error) | definite, an uncommitted transaction cannot commit later: buttons removed, `delivery_not_recorded` |
| `COMMIT` fails (result unknown) | recheck, below |

The recheck of an unknown `COMMIT` first destroys the failed connection (it is never returned to the pool), then runs in a fresh transaction:

1. It locks the same claim row `FOR UPDATE`. That waits for the original transaction to end, whichever way it ends, bounded by the server `lock_timeout`.
2. A second statement, started after the lock is granted, reads the delivery. It is a separate statement on purpose: a statement's snapshot is taken when it starts, so only a later statement is guaranteed to see a delivery that committed while the first one waited.
3. The exact delivery (same chat and message) exists: success if the intent is live pending, otherwise as for any recorded delivery. No delivery: `UPDATE telegram_prompt_claims SET abandoned_at = clock_timestamp()` and `COMMIT` in the same transaction; only after that commit are the buttons removed, so a delayed registration that was queued behind the lock finds the claim abandoned and records nothing.
4. Anything unresolved (the recheck's lock times out, a connection error, a second unknown `COMMIT`) never touches the message: a delivery may exist, and its buttons must keep working. The request fails with `delivery_not_recorded`.

The module relies on the server-side timeouts. The pool should enable TCP keep-alive so that a silently dead connection is eventually noticed.

If the process dies between the send and the registration, the claim stays without a delivery. The message's buttons are never honoured (a press needs a delivery row) and the intent expires; the module cannot find that message again.

## Final edit

`finalize(approvalId, outcome)` closes the Telegram message of a terminal approval. The `outcome` argument is validated and otherwise ignored: the text comes from the send intent's stored status (`unknown` is shown with the `failed` wording), so a stale or wrong hint cannot change what the message says. An intent that is not terminal yet (`pending`, `approved`, `sending`) is never edited, and there are no interim edits. Terminal statuses never change, so the status read by the lease below is final.

The retry state is in `telegram_deliveries`: `attempts` (leases taken) and `next_attempt_at` (when the next may be taken; it is the lease and the backoff in one). The order is lease, edit, record:

1. **Lease** (one pooled `UPDATE`, atomic across replicas): requires `finalized_at IS NULL`, `next_attempt_at <= clock_timestamp()` and a terminal intent status; it increments `attempts` and moves `next_attempt_at` to now plus the lease (three times the transport timeout plus five seconds). A concurrent caller, a tap or a sweep finds the row not due and does nothing. A replica that crashes mid-edit simply lets its lease run out.
2. **Edit**, bounded by the transport timeout, with no pooled connection held.
3. **Record**: `UPDATE ... SET outcome = $2, finalized_at = clock_timestamp() WHERE finalized_at IS NULL`, both columns together, only after the edit is confirmed ("message is not modified" counts) or Telegram reported a permanent failure. If recording itself fails, the lease runs out and the idempotent edit is repeated.

A failed edit leaves the row open. It reschedules `next_attempt_at` (only while this attempt's lease is still the latest) and `finalize` rejects with `transport_failed`:

| Failure | Handling |
|---|---|
| Bot API 400 with `message to edit not found`, `message can't be edited` or `MESSAGE_ID_INVALID` | permanent: outcome and `finalized_at` are recorded, no retry |
| 429 with `retry_after` | retry after `max(backoff, retry_after)`, at most one hour |
| anything else: timeout, network, 5xx, 403, a 400 with other wording | retry with backoff; unknown wording never ends the retries, because the buttons may still be on screen |

Backoff after the n-th attempt is 5 s × 2^(n−1), capped at 15 minutes. Retries do not need another tap, but a tap on a delivery whose retry is due is itself a retry (the update handler calls the same `finalize`); a tap while a retry is not due only answers the callback.

### Contract with the core's recovery sweep

The app runs `WriteStore.recover()` at startup and once a minute while enabled. It removes expired binding codes, settles expired intents and abandoned submissions, and calls `channel.finalize(approval_id, outcome)` for due deliveries. The selection follows the retry schedule.

```sql
SELECT approval_id, CASE WHEN status = 'unknown' THEN 'failed' ELSE status END AS outcome
FROM send_intents JOIN telegram_deliveries USING (user_id, approval_id)
WHERE finalized_at IS NULL
  AND next_attempt_at <= clock_timestamp()
  AND status IN ('sent', 'rejected', 'expired', 'failed', 'unknown')
ORDER BY next_attempt_at, updated_at
LIMIT 100
```

- `next_attempt_at <= clock_timestamp()` keeps leased rows and rows in backoff out of the batch, so a failing message does not occupy the batch or get hammered once a minute.
- The ordering serves the longest-due rows first, so a backlog drains oldest first and a few permanently failing rows cannot starve the rest (their `next_attempt_at` keeps moving out).
- The sweep only selects. The edit and its lease belong to `finalize`, which re-checks all of it atomically, so a stale batch or two replicas sweeping at once cannot double-edit. The `outcome` it passes is only a hint.
- The partial index `telegram_deliveries_due (next_attempt_at) WHERE finalized_at IS NULL` serves the filter.

## Tests

To run the entire suite as a non-root user with local PostgreSQL binaries, set both variables to the same binary directory. The wrapper and the core/runtime tests create separate private clusters with TCP disabled.

```sh
PG_BIN=/path/to/postgres/bin
PG_BIN="$PG_BIN" MAILBRIDGE_TEST_PG_BIN="$PG_BIN" bash test/with-private-postgres.sh test
```

[Runtime tests](../test/runtime-postgres.test.ts) exercise MCP requests, Telegram updates, actual grammY serialization and the Gmail adapter with simulated external APIs. They include mixed concurrent decisions and recovery of a failed edit on restart without another tap.

The fake-database tests run with `npm test`. The real-PostgreSQL tests are opt-in and run with `test/with-private-postgres.sh`, which starts a throwaway cluster on a private Unix socket with synthetic data and removes it afterwards. They apply every migration and check the constraints; they exercise one send under concurrent callers and replicas, a timeout with a queued caller, late-message neutralization, no connection held over the network, and expiry against a racing core expiry. They also exercise the recovery paths: a `COMMIT` whose reply is lost (applied, never applied, and applied late while the recheck waits), a recheck that cannot settle, a lock timeout on the claim row, a registration delayed behind an abandonment, an intent that stopped being live before the insert, concurrent finalizers across replicas, backoff and retry without a tap, recovery after a crash mid-edit, permanent failures, a hint that disagrees with the stored outcome, and the documented sweep query.

[Generic new-mail alerts](mail-foundation.md) require a separate per-mailbox opt-in after binding. Rebinding clears that permission.
