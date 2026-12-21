-- Recovery state for the Telegram approval module. It only adds columns and an index; 001 to 003 are unchanged.
--
-- telegram_prompt_claims.abandoned_at: set, under the claim row's lock, when a sent prompt could not be recorded
-- as a delivery and its buttons are about to be removed. A delivery is recorded only while the claim is not
-- abandoned, so a delayed registration can never attach a delivery to a message that was already neutralized.
ALTER TABLE telegram_prompt_claims ADD COLUMN abandoned_at TIMESTAMPTZ;

-- telegram_deliveries.next_attempt_at / attempts: the lease and retry schedule of the final edit. The edit is
-- claimed with one conditional UPDATE that moves next_attempt_at into the future and counts the attempt, so only
-- one replica edits at a time and a crashed replica's lease simply expires. A failed edit moves next_attempt_at
-- out by a bounded backoff. outcome and finalized_at are still set together, only after the edit is confirmed
-- (or failed permanently), so a row with finalized_at IS NULL is always due for another edit eventually.
ALTER TABLE telegram_deliveries
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  ADD COLUMN next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();

CREATE INDEX telegram_deliveries_due ON telegram_deliveries (next_attempt_at) WHERE finalized_at IS NULL;
