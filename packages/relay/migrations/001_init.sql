-- v2 relay schema. Ids are ULIDs; times are UTC milliseconds; JSON columns hold text.
-- Migrations are additive once deployed: add a new numbered file, never edit an old one.

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  github_id   INTEGER NOT NULL UNIQUE,
  login       TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE web_sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  user_id       TEXT REFERENCES users(id),
  name          TEXT NOT NULL,
  public_key    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER,
  revoked_at    INTEGER
);

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  device_id   TEXT REFERENCES devices(id),
  name        TEXT NOT NULL,
  path        TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE jobs (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id),
  prompt        TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN
                  ('queued','planning','implementing','reviewing','needs_approval','done','failed','cancelled')),
  paused_from   TEXT,
  rework_count  INTEGER NOT NULL DEFAULT 0,
  plan          TEXT,
  task_index    INTEGER NOT NULL DEFAULT 0,
  error         TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX jobs_by_state ON jobs (state, created_at);
CREATE INDEX jobs_by_project ON jobs (project_id, created_at);

CREATE TABLE steps (
  id                TEXT PRIMARY KEY,
  job_id            TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq               INTEGER NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('plan','implement','review')),
  state             TEXT NOT NULL CHECK (state IN ('queued','leased','running','succeeded','failed','cancelled')),
  attempt           INTEGER NOT NULL DEFAULT 0,
  max_attempts      INTEGER NOT NULL DEFAULT 3,
  lease_device_id   TEXT,
  lease_expires_at  INTEGER,
  input             TEXT NOT NULL,
  output            TEXT,
  error             TEXT,
  created_at        INTEGER NOT NULL,
  started_at        INTEGER,
  finished_at       INTEGER,
  UNIQUE (job_id, seq)
);
CREATE INDEX steps_queue ON steps (state, created_at, seq);
CREATE INDEX steps_leases ON steps (lease_expires_at) WHERE state IN ('leased','running');

CREATE TABLE approvals (
  id          TEXT PRIMARY KEY,
  step_id     TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  attempt     INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  input       TEXT NOT NULL,
  decision    TEXT CHECK (decision IN ('allow','deny')),
  created_at  INTEGER NOT NULL,
  decided_at  INTEGER
);

-- Append-only: the transcript, the audit log and the source of the SSE stream.
CREATE TABLE events (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      TEXT,
  step_id     TEXT,
  type        TEXT NOT NULL,
  actor       TEXT NOT NULL,
  payload     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX events_by_job ON events (job_id, seq);

CREATE TABLE usage (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  step_id        TEXT NOT NULL REFERENCES steps(id) ON DELETE CASCADE,
  attempt        INTEGER NOT NULL,
  model          TEXT NOT NULL,
  input_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_usd       REAL NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL
);

-- Daemon messages already handled, so a resent message is acked but not applied twice.
CREATE TABLE inbox (
  device_id    TEXT NOT NULL,
  message_id   TEXT NOT NULL,
  received_at  INTEGER NOT NULL,
  PRIMARY KEY (device_id, message_id)
) WITHOUT ROWID;
