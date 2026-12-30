-- Seeing and ending your sign-ins. A session row's primary key is the hash of
-- its cookie, which must never leave the server, so each session also gets a
-- public id the app can list and end. Jobs remember which sign-in started them,
-- so another browser starting a job can be flagged.
ALTER TABLE web_sessions ADD COLUMN public_id TEXT;
ALTER TABLE web_sessions ADD COLUMN user_agent TEXT;
ALTER TABLE web_sessions ADD COLUMN last_seen_at INTEGER;
UPDATE web_sessions SET public_id = lower(hex(randomblob(12))), last_seen_at = created_at WHERE public_id IS NULL;
CREATE UNIQUE INDEX web_sessions_public_id ON web_sessions (public_id);

ALTER TABLE jobs ADD COLUMN created_session TEXT;
