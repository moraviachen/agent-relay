-- Choosing agents per role. A machine reports which agents it has; you pick
-- one per role per machine (machine_settings), optionally overridden per job;
-- each step records the agent and model it was given.
ALTER TABLE devices ADD COLUMN os TEXT;
ALTER TABLE devices ADD COLUMN arch TEXT;
ALTER TABLE devices ADD COLUMN capabilities TEXT;      -- JSON: the agents the machine reported
ALTER TABLE devices ADD COLUMN capabilities_at INTEGER;

CREATE TABLE machine_settings (
  device_id      TEXT PRIMARY KEY REFERENCES devices(id),
  roles          TEXT NOT NULL,                       -- JSON: planner, implementer, reviewer
  local_enabled  INTEGER NOT NULL DEFAULT 1,
  updated_at     INTEGER NOT NULL
);

ALTER TABLE jobs ADD COLUMN agents TEXT;                -- JSON: the roles as chosen when the job was created
ALTER TABLE steps ADD COLUMN agent TEXT;
ALTER TABLE steps ADD COLUMN model TEXT;
ALTER TABLE usage ADD COLUMN agent TEXT;
CREATE INDEX projects_by_device ON projects (device_id);

-- Disconnected from the app on purpose: still paired, but the relay turns its
-- connections away until you reconnect it.
ALTER TABLE devices ADD COLUMN paused_at INTEGER;
