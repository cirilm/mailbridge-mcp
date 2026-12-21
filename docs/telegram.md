# Telegram approval module

`src/telegram` is the P1 Telegram side of [the approval contracts](approval-foundation.md): the owner's private binding, the approval prompt with Approve and Reject buttons, bounded webhook handling and finalization. The caller injects the PostgreSQL pool, the Bot API transport and the decision sink; the module installs no webhook, polls nothing and holds no bot token.

Apply `003_telegram_prompt_claims.sql` after 002 (`npm run migrate` applies every migration in order). It only adds a table, so 001 and 002 are unchanged.

## Concurrency

- A binding whose update hits the unique Telegram ID constraint runs under a savepoint, so the losing code is still spent.
- `requestApproval` sends at most one prompt per approval, across callers and replicas, and holds no pooled connection, transaction or lock while Telegram is called:
  1. A short transaction (lock and statement timeouts bound every statement) rechecks the intent and the owner's private binding under shared row locks, then inserts the approval into `telegram_prompt_claims` with `ON CONFLICT DO NOTHING RETURNING`. It commits before any network call.
  2. Only the caller that inserted the claim sends: one bounded `sendMessage` outside any transaction. The returned message must be in the owner's chat.
  3. The message is then recorded in `telegram_deliveries`. If recording fails or the message landed elsewhere, its buttons are removed.
- A duplicate request returns normally when a delivery is already recorded. While the claim holder has not recorded one, the duplicate fails with `not_pending`; it neither waits nor sends.
- A claim is never released, not after a failed send and not after a timeout, because the message may exist. The next prompt for that approval is therefore not sent; the intent simply expires. The claim is removed only with its send intent (`ON DELETE CASCADE` on the composite foreign key to `send_intents`).
- When a send finishes after the caller's bounded wait, a bounded best-effort edit removes the buttons of that late message. It gets no delivery row, so its buttons can never be honoured.
- Messages are edited only to close them; there is no interim "decision received" edit, which could overwrite a final result.
- An expired pending callback closes the intent with one statement: a conditional `pending → expired` update and the `send_draft` / `expired` audit row (`UPDATE ... RETURNING` feeding `INSERT INTO audit_log ... SELECT`). Only the writer whose update matches gets a row, so a press racing another press or the core's own expiry leaves exactly one audit row. The message is finalized from the status the database then reports.
- The webhook slot stays taken until a slow decision settles; the callback is still answered once.

## Tests

The fake-database tests run with `npm test`. The real-PostgreSQL concurrency tests are opt-in and run with `test/with-private-postgres.sh`, which starts a throwaway cluster on a private Unix socket with synthetic data and removes it afterwards. They apply every migration, check the claim table's constraints, and exercise one send under concurrent callers and replicas, a timeout with a queued caller, late-message neutralization, no connection held over the network, and expiry against a racing core expiry.
