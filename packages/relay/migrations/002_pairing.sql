-- Pairing a Mac: the web app shows a one-time code; the daemon trades it for a
-- device row holding its public key. Only a hash of the code is stored.
CREATE TABLE pairing_codes (
  code_hash   TEXT PRIMARY KEY,
  name        TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  device_id   TEXT REFERENCES devices(id)
);

-- What happened to each handled daemon message, so a resend gets the same answer.
-- NULL = applied; otherwise the refusal code (e.g. 'stale_attempt').
ALTER TABLE inbox ADD COLUMN outcome TEXT;
