-- Legacy chat-only values are preserved but never authorize a decision.
ALTER TABLE users
  ADD COLUMN telegram_user_id TEXT UNIQUE,
  ADD CHECK (telegram_user_id IS NULL OR
    (telegram_chat IS NOT NULL AND telegram_chat = telegram_user_id AND telegram_user_id ~ '^[1-9][0-9]*$')),
  ADD UNIQUE (user_id, telegram_user_id, telegram_chat);

CREATE TABLE telegram_binding_codes (
  code_hash TEXT PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  user_id TEXT NOT NULL UNIQUE REFERENCES users ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes')
);

ALTER TABLE accounts
  ADD UNIQUE (user_id, account_id),
  ADD COLUMN granted_capabilities TEXT[] NOT NULL DEFAULT '{}'
    CHECK (granted_capabilities <@ ARRAY['draft','send']);

-- One counter per operation and window at each scope. NULL account means user-wide.
CREATE TABLE write_rate_limits (
  user_id TEXT NOT NULL REFERENCES users ON DELETE CASCADE,
  account_id TEXT,
  operation TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  used INTEGER NOT NULL CHECK (used > 0),
  FOREIGN KEY (user_id, account_id) REFERENCES accounts(user_id, account_id) ON DELETE CASCADE,
  UNIQUE (user_id, account_id, operation, window_start)
);
CREATE UNIQUE INDEX write_limits_user ON write_rate_limits(user_id, operation, window_start)
  WHERE account_id IS NULL;

CREATE TABLE send_intents (
  approval_id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  user_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  draft_id TEXT NOT NULL CHECK (draft_id <> ''),
  content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[0-9a-f]{64}$'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','approved','sending','sent','failed','unknown','rejected','expired')),
  pending_slot SMALLINT NOT NULL CHECK (pending_slot BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp() + interval '10 minutes',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  provider_message_id TEXT,
  CHECK (expires_at = created_at + interval '10 minutes'),
  FOREIGN KEY (user_id, account_id) REFERENCES accounts(user_id, account_id) ON DELETE CASCADE,
  UNIQUE (user_id, idempotency_key),
  UNIQUE (user_id, approval_id)
);
CREATE UNIQUE INDEX send_pending_cap ON send_intents(user_id, pending_slot)
  WHERE status IN ('pending','approved');
CREATE UNIQUE INDEX send_once ON send_intents(user_id, account_id, draft_id)
  WHERE status IN ('pending','approved','sending','unknown','sent');
CREATE INDEX send_expiry ON send_intents(expires_at) WHERE status IN ('pending','approved');

-- Identity and deadline are immutable. Never reclaim a sending or ambiguous attempt.
CREATE FUNCTION guard_send_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Account and user cascades must preserve unresolved submissions.
  IF TG_OP = 'DELETE' THEN
    IF OLD.status IN ('sending','unknown') THEN
      RAISE EXCEPTION 'Cannot delete unresolved send intent';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.created_at > clock_timestamp() THEN
      RAISE EXCEPTION 'Invalid initial send intent';
    END IF;
  ELSE
    IF (NEW.approval_id, NEW.user_id, NEW.account_id, NEW.draft_id, NEW.content_hash,
        NEW.idempotency_key, NEW.created_at, NEW.expires_at, NEW.pending_slot)
       IS DISTINCT FROM
       (OLD.approval_id, OLD.user_id, OLD.account_id, OLD.draft_id, OLD.content_hash,
        OLD.idempotency_key, OLD.created_at, OLD.expires_at, OLD.pending_slot)
       OR NOT (
         (OLD.status = 'pending' AND NEW.status IN ('approved','rejected','failed','expired')) OR
         (OLD.status = 'approved' AND NEW.status IN ('sending','failed','expired')) OR
         (OLD.status = 'sending' AND NEW.status IN ('sent','failed','unknown'))
       ) THEN
      RAISE EXCEPTION 'Invalid send transition';
    END IF;
  END IF;
  NEW.updated_at := clock_timestamp();
  IF NEW.status IN ('pending','approved','sending') AND NEW.expires_at <= NEW.updated_at THEN
    RAISE EXCEPTION 'Expired send intent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER send_transition BEFORE INSERT OR UPDATE OR DELETE ON send_intents
  FOR EACH ROW EXECUTE FUNCTION guard_send_intent();

CREATE TABLE telegram_deliveries (
  approval_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  telegram_user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  finalized_at TIMESTAMPTZ,
  outcome TEXT CHECK (outcome IN ('sent','rejected','expired','failed')),
  CHECK ((outcome IS NULL) = (finalized_at IS NULL)),
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (user_id, approval_id) REFERENCES send_intents(user_id, approval_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id, telegram_user_id, chat_id)
    REFERENCES users(user_id, telegram_user_id, telegram_chat) ON DELETE CASCADE
);

-- attachment_hashes and subject_hash already exist in 001.
ALTER TABLE audit_log ADD COLUMN recipient_hashes TEXT[];
