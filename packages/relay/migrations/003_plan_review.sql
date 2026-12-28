-- Plan review: a job stops at 'plan_review' until you approve its plan, unless it
-- runs on autopilot. Every job also gets the git branch that collects its commits.
-- SQLite can't change a CHECK constraint in place, so the jobs table is rebuilt
-- (migrations run with foreign keys off, so steps aren't touched; see migrate.ts).

CREATE TABLE jobs_new (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects(id),
  prompt        TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN
                  ('queued','planning','plan_review','implementing','reviewing','needs_approval','done','failed','cancelled')),
  paused_from   TEXT,
  autopilot     INTEGER NOT NULL DEFAULT 0,
  rework_count  INTEGER NOT NULL DEFAULT 0,
  plan          TEXT,
  task_index    INTEGER NOT NULL DEFAULT 0,
  branch        TEXT NOT NULL,
  error         TEXT,
  version       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);

-- Jobs from before plan review ran without it, so they count as autopilot.
INSERT INTO jobs_new (id, project_id, prompt, state, paused_from, autopilot, rework_count, plan, task_index,
                      branch, error, version, created_at, updated_at)
SELECT id, project_id, prompt, state, paused_from, 1, rework_count, plan, task_index,
       'relay/' || lower(substr(id, 17)), error, version, created_at, updated_at
  FROM jobs;

DROP TABLE jobs;
ALTER TABLE jobs_new RENAME TO jobs;
CREATE INDEX jobs_by_state ON jobs (state, created_at);
CREATE INDEX jobs_by_project ON jobs (project_id, created_at);
