ALTER TABLE users DROP CONSTRAINT users_email_key,
  ADD COLUMN disabled_at TIMESTAMPTZ;
COMMENT ON COLUMN users.email IS 'Informational only. Never use for identity resolution or account linking.';

CREATE TABLE identities (
  issuer TEXT NOT NULL CHECK (btrim(issuer) <> ''),
  subject TEXT NOT NULL CHECK (btrim(subject) <> ''),
  user_id TEXT NOT NULL UNIQUE REFERENCES users(user_id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  google_sub TEXT,
  microsoft_tid UUID,
  microsoft_oid UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ,
  PRIMARY KEY (issuer,subject),
  UNIQUE (issuer,provider,google_sub),
  UNIQUE (issuer,provider,microsoft_tid,microsoft_oid),
  CHECK (CASE provider WHEN 'google' THEN
    google_sub IS NOT NULL AND btrim(google_sub) <> '' AND microsoft_tid IS NULL AND microsoft_oid IS NULL
    ELSE google_sub IS NULL AND microsoft_tid IS NOT NULL AND microsoft_oid IS NOT NULL END)
);

CREATE FUNCTION reject_identity_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Identity bindings are immutable';
END
$$;
CREATE TRIGGER immutable_identity BEFORE UPDATE OF
  issuer,subject,user_id,provider,google_sub,microsoft_tid,microsoft_oid,created_at ON identities
  FOR EACH ROW EXECUTE FUNCTION reject_identity_change();

ALTER TABLE mcp_tokens ADD COLUMN scopes TEXT[] NOT NULL DEFAULT '{read,connect,draft,send}'
  CHECK (scopes <@ ARRAY['read','connect','draft','send'] AND array_ndims(scopes) = 1);
