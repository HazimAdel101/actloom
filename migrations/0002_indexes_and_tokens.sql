DROP TABLE sign_in;
CREATE INDEX tasks_created ON tasks(user_id,created_at) WHERE deleted_at IS NULL;
CREATE INDEX tasks_completion_history ON tasks(user_id,completed_at) WHERE deleted_at IS NULL;
CREATE INDEX tasks_start ON tasks(user_id,start_date) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX activity_undo ON activity(user_id,seq DESC) WHERE undoable=1 AND undone_at IS NULL;
CREATE TABLE personal_tokens (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  digest TEXT NOT NULL UNIQUE, label TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX tokens_user ON personal_tokens(user_id,created_at);
CREATE INDEX tokens_expiration ON personal_tokens(expires_at);
