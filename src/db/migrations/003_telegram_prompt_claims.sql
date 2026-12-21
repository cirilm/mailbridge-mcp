-- One row per approval whose Telegram prompt has been claimed for sending. The claim is taken in a short
-- transaction and committed before the Telegram call, so no connection or lock is held over the network. A claim
-- is never released: when the send outcome is unknown, the message may exist, so no second prompt is sent for
-- the approval. The claim disappears only with its send intent.
CREATE TABLE telegram_prompt_claims (
  approval_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (user_id, approval_id) REFERENCES send_intents(user_id, approval_id) ON DELETE CASCADE
);
