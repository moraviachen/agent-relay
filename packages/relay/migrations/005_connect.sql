-- Connecting a machine without a code typed into it: the machine asks (with its
-- public key) and shows a short code; a signed-in user enters that code and
-- allows it. Only a hash of the code is stored. "Expired" is derived from
-- expires_at, so a pending row past it counts as expired.
CREATE TABLE connect_requests (
  id          TEXT PRIMARY KEY,
  code_hash   TEXT NOT NULL UNIQUE,
  public_key  TEXT NOT NULL,
  name        TEXT NOT NULL,
  os          TEXT,
  arch        TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  decided_at  INTEGER,
  decided_by  TEXT,
  device_id   TEXT REFERENCES devices(id)
);
CREATE INDEX connect_requests_open ON connect_requests (status, expires_at);
