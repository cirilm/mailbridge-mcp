ALTER TABLE accounts DROP CONSTRAINT accounts_granted_capabilities_check;
ALTER TABLE mcp_tokens DROP CONSTRAINT mcp_tokens_scopes_check;
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey)
    WHERE c.contype='c' AND (c.conrelid,a.attname) IN
      (('accounts'::regclass,'granted_capabilities'),('mcp_tokens'::regclass,'scopes'))
  ) THEN RAISE EXCEPTION 'Unexpected legacy capability constraint'; END IF;
END $$;
ALTER TABLE accounts
  ADD CHECK (granted_capabilities <@ ARRAY['draft','send','organize']),
  ADD COLUMN organize_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN consent_revision uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD CHECK (NOT organize_enabled OR mailbox_type='own');
ALTER TABLE imap_provisions ADD COLUMN organize_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE mcp_tokens ADD CHECK (scopes <@ ARRAY['read','connect','draft','send','organize','notify']
  AND array_ndims(scopes)=1);

CREATE FUNCTION invalidate_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.consent_revision := gen_random_uuid();
  RETURN NEW;
END $$;
CREATE TRIGGER consent_change BEFORE UPDATE OF auth_type,organize_enabled,granted_capabilities ON accounts
  FOR EACH ROW WHEN (OLD.auth_type IS DISTINCT FROM NEW.auth_type
    OR OLD.organize_enabled IS DISTINCT FROM NEW.organize_enabled
    OR NOT (OLD.granted_capabilities @> NEW.granted_capabilities AND OLD.granted_capabilities <@ NEW.granted_capabilities))
  EXECUTE FUNCTION invalidate_consent();

CREATE TABLE organization_attempts (
  user_id text NOT NULL, account_id text NOT NULL, fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
  attempt uuid PRIMARY KEY DEFAULT gen_random_uuid(), created_at timestamptz NOT NULL DEFAULT now(),
  tool text NOT NULL CHECK(tool IN ('move_message','archive_message','modify_labels')),
  outcome text NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','unknown','ok','rejected')),
  FOREIGN KEY(user_id,account_id) REFERENCES accounts(user_id,account_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX unresolved_move ON organization_attempts(user_id,account_id,fingerprint)
  WHERE outcome IN ('pending','unknown');

-- A single permanent polling job per opt-in. Hints during a lease set dirty again.
CREATE TABLE notification_jobs (
  user_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY(user_id,account_id),
  FOREIGN KEY(user_id,account_id) REFERENCES accounts(user_id,account_id) ON DELETE CASCADE,
  lifecycle text[] NOT NULL DEFAULT '{}', claimed_lifecycle text[] NOT NULL DEFAULT '{}',
  failures integer NOT NULL DEFAULT 0,
  alert_after timestamptz NOT NULL DEFAULT now(),
  alert_pending boolean NOT NULL DEFAULT false,
  telegram_user_id text, cursor_value text CHECK(octet_length(cursor_value) BETWEEN 1 AND 16384),
  due timestamptz NOT NULL DEFAULT now(), dirty boolean NOT NULL DEFAULT true,
  lease uuid, lease_until timestamptz, CHECK ((lease IS NULL)=(lease_until IS NULL))
);
CREATE INDEX notification_due ON notification_jobs(due);
CREATE TABLE notification_events (
  user_id text NOT NULL, account_id text NOT NULL, message_id text NOT NULL CHECK(octet_length(message_id) BETWEEN 1 AND 1024),
  event_id bigserial PRIMARY KEY, expires_at timestamptz NOT NULL,
  UNIQUE(user_id,account_id,message_id),
  FOREIGN KEY(user_id,account_id) REFERENCES notification_jobs ON DELETE CASCADE
);
CREATE INDEX notification_page ON notification_events(user_id,account_id,event_id);
CREATE INDEX notification_expiry ON notification_events(expires_at);

CREATE TABLE notification_push (
  binding_id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
  address_hash text NOT NULL,
  user_id text NOT NULL, account_id text NOT NULL, PRIMARY KEY(user_id,account_id),
  FOREIGN KEY(user_id,account_id) REFERENCES notification_jobs ON DELETE CASCADE,
  provider text NOT NULL CHECK(provider IN ('gmail','m365')),
  subscription_id text UNIQUE CHECK(octet_length(subscription_id) BETWEEN 1 AND 512),
  tenant uuid, resource text CHECK(octet_length(resource) BETWEEN 1 AND 1024),
  validation_hash text UNIQUE CHECK(validation_hash ~ '^[0-9a-f]{64}$'),
  state_hash text UNIQUE CHECK(state_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  CHECK(CASE WHEN provider='gmail' THEN subscription_id IS NULL AND tenant IS NULL AND resource IS NULL AND state_hash IS NULL
    ELSE tenant IS NOT NULL AND resource IS NOT NULL AND state_hash IS NOT NULL END)
);
CREATE TABLE notification_hints (
  binding_id uuid REFERENCES notification_push(binding_id) ON DELETE CASCADE,
  fingerprint text NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(binding_id,fingerprint)
);
CREATE INDEX hint_expiry ON notification_hints(expires_at);
-- Independent of owner/account lifetime. No credentials or callback secrets.
CREATE TABLE notification_cleanup (
  address_hash text NOT NULL, failures integer NOT NULL DEFAULT 0,
  id bigserial PRIMARY KEY, user_id text NOT NULL, account_id text NOT NULL, provider text NOT NULL,
  subscription_id text, tenant uuid, resource text, expires_at timestamptz NOT NULL,
  due timestamptz NOT NULL DEFAULT now(), lease uuid, lease_until timestamptz
);
CREATE FUNCTION queue_push_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.expires_at > now() AND (OLD.provider='gmail' OR OLD.subscription_id IS NOT NULL) THEN
    INSERT INTO notification_cleanup(address_hash,user_id,account_id,provider,subscription_id,tenant,resource,expires_at)
      VALUES(OLD.address_hash,OLD.user_id,OLD.account_id,OLD.provider,OLD.subscription_id,OLD.tenant,OLD.resource,OLD.expires_at);
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER push_cleanup AFTER DELETE ON notification_push FOR EACH ROW EXECUTE FUNCTION queue_push_cleanup();

-- A new Telegram binding always needs separate consent, even after re-linking.
CREATE FUNCTION revoke_notification_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE notification_jobs SET telegram_user_id=NULL,alert_pending=false WHERE user_id=OLD.user_id;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_chat_change AFTER UPDATE OF telegram_user_id ON users
  FOR EACH ROW WHEN (OLD.telegram_user_id IS DISTINCT FROM NEW.telegram_user_id)
  EXECUTE FUNCTION revoke_notification_chat();
