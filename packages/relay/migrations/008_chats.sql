-- Chats: a conversation with one agent on one machine, with no project and no
-- tools. Each reply is an assistant message that the relay hands to the chat's
-- machine (a "turn"); the reply streams into its text as it's written.
CREATE TABLE chats (
  id          TEXT PRIMARY KEY,
  device_id   TEXT REFERENCES devices(id),
  agent       TEXT NOT NULL,
  model       TEXT,
  title       TEXT NOT NULL,
  resume_id   TEXT,                  -- the agent's own conversation id, to continue it
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER
);
CREATE INDEX chats_recent ON chats (deleted_at, updated_at);

CREATE TABLE chat_messages (
  id             TEXT PRIMARY KEY,
  chat_id        TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  seq            INTEGER NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  text           TEXT NOT NULL DEFAULT '',
  state          TEXT NOT NULL CHECK (state IN ('done', 'queued', 'running', 'failed', 'cancelled')),
  error          TEXT,
  device_id      TEXT,               -- the machine writing it, while running
  started_at     INTEGER,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  cost_usd       REAL,           -- a reply's usage lives here (the usage table is per step)
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  UNIQUE (chat_id, seq)
);
CREATE INDEX chat_turns_open ON chat_messages (state, created_at) WHERE role = 'assistant';
