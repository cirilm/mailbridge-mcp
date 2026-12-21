CREATE TABLE tool_quotas (
  owner_id text NOT NULL,
  tool text NOT NULL,
  window_start timestamptz NOT NULL,
  used integer NOT NULL CHECK (used > 0),
  PRIMARY KEY(owner_id, tool, window_start)
);
CREATE INDEX tool_quotas_retention ON tool_quotas(window_start);
