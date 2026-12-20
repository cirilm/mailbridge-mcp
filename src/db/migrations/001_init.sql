-- MailBridge MCP initial schema

CREATE TABLE IF NOT EXISTS users (
  user_id        TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  telegram_chat  TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS accounts (
  account_id     TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  provider       TEXT NOT NULL CHECK (provider IN ('m365', 'gmail', 'imap')),
  address        TEXT NOT NULL,
  label          TEXT NOT NULL,
  mailbox_type   TEXT NOT NULL DEFAULT 'own' CHECK (mailbox_type IN ('own', 'shared')),
  auth_type      TEXT NOT NULL CHECK (auth_type IN ('oauth2', 'app_password')),
  credentials    TEXT NOT NULL, -- encrypted blob, see src/crypto/credentials.ts
  send_policy    TEXT NOT NULL DEFAULT 'draft_only' CHECK (send_policy IN ('draft_only', 'confirm')),
  is_default     BOOLEAN NOT NULL DEFAULT false,
  status         TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'reauth_required', 'error')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, address)
);
CREATE INDEX IF NOT EXISTS accounts_user_idx ON accounts(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_one_default ON accounts(user_id) WHERE is_default;

CREATE TABLE IF NOT EXISTS recipient_rules (
  account_id     TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('allow', 'deny')),
  pattern        TEXT NOT NULL, -- exact address or "@domain"
  PRIMARY KEY (account_id, kind, pattern)
);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  token_hash     TEXT PRIMARY KEY, -- sha256 of the bearer token
  user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  label          TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at     TIMESTAMPTZ
);

-- No message bodies, ever. Recipients and hashes only.
CREATE TABLE IF NOT EXISTS audit_log (
  id             BIGSERIAL PRIMARY KEY,
  at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_id        TEXT NOT NULL,
  account_id     TEXT,
  tool           TEXT NOT NULL,
  result         TEXT NOT NULL, -- ok | error code
  recipients     TEXT[],
  subject_hash   TEXT,
  attachment_hashes TEXT[]
);
CREATE INDEX IF NOT EXISTS audit_user_at_idx ON audit_log(user_id, at DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
  name           TEXT PRIMARY KEY,
  applied_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
