CREATE TABLE test_light (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'test-light'),
  is_on INTEGER NOT NULL CHECK (is_on IN (0, 1))
);

INSERT INTO test_light (id, is_on) VALUES ('test-light', 0);

CREATE TABLE google_links (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_hash TEXT UNIQUE,
  code_expires_at INTEGER NOT NULL,
  refresh_hash TEXT UNIQUE,
  CHECK ((code_hash IS NULL) <> (refresh_hash IS NULL))
);

CREATE INDEX google_links_code_expiry ON google_links (code_expires_at) WHERE code_hash IS NOT NULL;

CREATE TABLE google_access_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL,
  link_id TEXT NOT NULL REFERENCES google_links (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE INDEX google_access_tokens_link ON google_access_tokens (link_id);
CREATE INDEX google_access_tokens_expiry ON google_access_tokens (expires_at);
