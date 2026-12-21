CREATE DOMAIN mail_hostname AS text CHECK (
  length(VALUE) <= 253 AND
  VALUE ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$' AND
  VALUE !~ '\.(localhost|local|internal|home|lan|arpa|onion)$'
);

CREATE TABLE imap_provisions (
  user_id text NOT NULL,
  account_id text NOT NULL,
  PRIMARY KEY (user_id, account_id),
  FOREIGN KEY (user_id, account_id) REFERENCES accounts(user_id, account_id) ON DELETE CASCADE,
  address text NOT NULL CHECK (address = lower(address) AND length(address) <= 254
    AND address ~ '^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+$'),
  username text NOT NULL CHECK (length(username) BETWEEN 1 AND 512 AND username = btrim(username)
    AND username !~ '[[:cntrl:]]'),
  username_override boolean NOT NULL DEFAULT false,
  CHECK (username_override OR lower(username) = address),
  host mail_hostname NOT NULL,
  smtp_host mail_hostname,
  drafts_folder text CHECK (length(drafts_folder) BETWEEN 1 AND 512 AND drafts_folder !~ '[[:cntrl:]]'),
  sent_folder text CHECK (length(sent_folder) BETWEEN 1 AND 512 AND sent_folder !~ '[[:cntrl:]]'),
  append_sent boolean NOT NULL DEFAULT false,
  verified_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
