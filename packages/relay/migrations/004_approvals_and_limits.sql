-- Phone approvals: why the Mac asked, your note, and who decided.
ALTER TABLE approvals ADD COLUMN reason TEXT NOT NULL DEFAULT '';
ALTER TABLE approvals ADD COLUMN note TEXT;
ALTER TABLE approvals ADD COLUMN decided_by TEXT;
CREATE INDEX approvals_by_step ON approvals (step_id, created_at);

-- A step stopped by Claude's usage limit waits until then before it's handed out again.
ALTER TABLE steps ADD COLUMN not_before INTEGER;
