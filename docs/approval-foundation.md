# P1 approval integration

Apply 002 after 001 before starting the updated service. Existing accounts have no write grants. OAuth must pass verified `grantedCapabilities` to the connection plan on every connection. Check the relevant grant, current owner, status, policy and recipient rules at each write. Refresh must handle any scope reduction before using refreshed credentials.

- Keep `DraftSnapshot` internal. Bind the hash to the complete sendable content, including sender, all recipient classes, bodies, headers, attachment metadata and bytes, and provider version. Re-read and compare before submission. For Gmail and IMAP submit the exact approved MIME bytes. For Graph require the approved snapshot and changeKey, failing closed if submission cannot be bound to the reviewed content. A timeout after submission is `send_unknown`.
- Lock the owner row first. In one transaction charge both `write_rate_limits` counters with bounded upserts, expire stale pending/approved rows and allocate a free pending slot (1–5 per user). For the user counter use `ON CONFLICT (user_id, operation, window_start) WHERE account_id IS NULL` to match the partial unique index. For the account counter use `ON CONFLICT (user_id, account_id, operation, window_start)`. Reuse an idempotency key only for the same owner/account/draft/hash. Use the returned approval ID and database expiry in milliseconds. Use opaque IDs and idempotency key hashes encoded as 64 lowercase hex characters. Write only hashes to the audit fields `recipient_hashes`, `subject_hash` and `attachment_hashes`.
- Replace any prior binding code for the user. Store only SHA-256 hex of a high-entropy code. For a private chat with matching sender and chat IDs, atomically consume with `DELETE ... WHERE code_hash = $1 AND expires_at > clock_timestamp() RETURNING user_id` and bind both IDs in the same transaction. Reject rebinding. Legacy chat alone grants nothing.
- Send only To/Cc in `recipients` and a Bcc count. Record the returned Telegram message in `telegram_deliveries`. The channel must verify a private chat and match the approval ID, sender, chat and exact callback message against the delivery and current binding. Pass the observed `telegramUserId`, `chatId` and `messageId` with `approvalId` to the sink. The sink must independently recheck all four values, owner and current private chat binding in the transaction that conditionally transitions a live pending row. Reject missing or mismatched deliveries.
- Claim approved → sending with a conditional update and commit before provider I/O. Only the winner submits once. Record sent, definitive failed, or unknown. Recover abandoned sending as unknown. Never retry unknown. Account deletion is blocked while any intent is sending or unknown. Finalize the mapped message idempotently and set outcome and finalized_at together. For unknown, use the failed UI outcome with uncertainty-safe wording and retain unknown in the database.

Telegram module concurrency (`src/telegram`):

- A binding whose update hits the unique Telegram ID constraint runs under a savepoint, so the losing code is still spent.
- `requestApproval` serializes per approval across replicas with `pg_advisory_xact_lock` taken in a transaction on one dedicated connection that carries every statement of the request. Delivery and intent are rechecked under the lock before the single bounded Telegram call. Waiters stop after three transport timeouts with the `timeout` error.
- Messages are edited only to close them; no interim "decision received" edit, which could overwrite a final result.
- An expired pending callback closes the intent with a conditional `pending → expired` update and finalizes from the status the database then reports.
- The webhook slot stays taken until a slow decision settles; the callback is still answered once.

Run `psql -X -f test/approval-migration.sql` against an empty disposable PostgreSQL database to check upgrade and constraints.

Run the opt-in real-PostgreSQL Telegram concurrency tests with `test/with-private-postgres.sh`. It starts a throwaway cluster on a private Unix socket with synthetic data and removes it afterwards.
