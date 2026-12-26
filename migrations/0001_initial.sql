CREATE TABLE accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL, created_at INTEGER NOT NULL,
  preferences TEXT NOT NULL DEFAULT '{}', telegram_chat TEXT UNIQUE, link_code TEXT UNIQUE,
  link_expires INTEGER, auth_epoch TEXT NOT NULL
) STRICT;
CREATE TABLE sign_in (
  id TEXT PRIMARY KEY, authorization TEXT NOT NULL, verifier TEXT NOT NULL, nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sign_in_expiry ON sign_in(expires_at);
CREATE TABLE projects (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL, details TEXT NOT NULL, archived_at INTEGER, deleted_at INTEGER,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(user_id,id)
) STRICT;
CREATE INDEX projects_user ON projects(user_id, deleted_at, name);
CREATE TABLE series (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  template TEXT NOT NULL, rule TEXT NOT NULL, timezone TEXT NOT NULL, anchor TEXT NOT NULL,
  cursor TEXT NOT NULL, next_at INTEGER, waiting_task TEXT, paused INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1, UNIQUE(user_id,id)
) STRICT;
CREATE INDEX series_due ON series(next_at) WHERE paused=0 AND next_at IS NOT NULL;
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT, status TEXT NOT NULL, priority TEXT NOT NULL,
  start_date TEXT, due_date TEXT, due_time TEXT, due_at INTEGER, timezone TEXT NOT NULL,
  estimate_minutes INTEGER, actual_minutes INTEGER, project_id TEXT, parent_id TEXT,
  series_id TEXT, occurrence TEXT, tags TEXT NOT NULL, checklist TEXT NOT NULL, notes TEXT,
  completed_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  archived_at INTEGER, deleted_at INTEGER, revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE(user_id,id), UNIQUE(series_id,occurrence),
  FOREIGN KEY(user_id,project_id) REFERENCES projects(user_id,id),
  FOREIGN KEY(user_id,parent_id) REFERENCES tasks(user_id,id),
  FOREIGN KEY(user_id,series_id) REFERENCES series(user_id,id)
) STRICT;
CREATE INDEX tasks_recent ON tasks(user_id,updated_at DESC,id);
CREATE INDEX tasks_due ON tasks(user_id,due_date,id) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX tasks_late ON tasks(user_id,due_at) WHERE deleted_at IS NULL AND archived_at IS NULL AND completed_at IS NULL;
CREATE INDEX tasks_completed ON tasks(user_id,completed_at) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX tasks_project ON tasks(user_id,project_id) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX tasks_parent ON tasks(user_id,parent_id);
CREATE INDEX tasks_series ON tasks(user_id,series_id);
CREATE TABLE dependencies (
  user_id TEXT NOT NULL, task_id TEXT NOT NULL, prerequisite_id TEXT NOT NULL,
  PRIMARY KEY(user_id,task_id,prerequisite_id),
  FOREIGN KEY(user_id,task_id) REFERENCES tasks(user_id,id) ON DELETE CASCADE,
  FOREIGN KEY(user_id,prerequisite_id) REFERENCES tasks(user_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX dependencies_reverse ON dependencies(user_id,prerequisite_id);
CREATE TRIGGER dependencies_acyclic BEFORE INSERT ON dependencies BEGIN
  SELECT RAISE(ABORT,'Dependency cycle') WHERE EXISTS (
    WITH RECURSIVE reach(id) AS (
      VALUES (NEW.prerequisite_id)
      UNION SELECT d.prerequisite_id FROM dependencies d JOIN reach r ON d.task_id=r.id
        WHERE d.user_id=NEW.user_id
    ) SELECT 1 FROM reach WHERE id=NEW.task_id
  );
END;
CREATE TRIGGER parent_acyclic_insert BEFORE INSERT ON tasks WHEN NEW.parent_id=NEW.id BEGIN
  SELECT RAISE(ABORT,'Parent cycle');
END;
CREATE TRIGGER parent_acyclic BEFORE UPDATE OF parent_id ON tasks WHEN NEW.parent_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'Parent cycle') WHERE EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      VALUES(NEW.parent_id)
      UNION SELECT t.parent_id FROM tasks t JOIN ancestors a ON t.id=a.id
        WHERE t.user_id=NEW.user_id AND t.parent_id IS NOT NULL
    ) SELECT 1 FROM ancestors WHERE id=NEW.id
  );
END;
CREATE TABLE activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  task_id TEXT, action TEXT NOT NULL, before_state TEXT, after_revision INTEGER,
  at INTEGER NOT NULL, undone_at INTEGER, undoable INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX activity_user ON activity(user_id,seq DESC);
CREATE TABLE requests (
  user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  key TEXT NOT NULL, fingerprint TEXT NOT NULL, response TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,key)
) STRICT;
CREATE INDEX requests_expiry ON requests(expires_at);
-- Used inside atomic batches. A stale revision aborts and rolls back the entire batch.
CREATE TABLE mutation_guard (ok INTEGER NOT NULL CHECK(ok=1)) STRICT;
CREATE TABLE reminders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  task_id TEXT, next_at INTEGER, offset_minutes INTEGER, repeat_minutes INTEGER,
  message TEXT, cancelled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY(user_id,task_id) REFERENCES tasks(user_id,id) ON DELETE CASCADE
) STRICT;
CREATE INDEX reminders_due ON reminders(next_at) WHERE cancelled=0 AND next_at IS NOT NULL;
CREATE INDEX reminders_task ON reminders(user_id,task_id);
CREATE TABLE deliveries (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  reminder_id TEXT REFERENCES reminders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, scheduled_at INTEGER NOT NULL, next_at INTEGER,
  message TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER, last_error TEXT
) STRICT;
CREATE INDEX deliveries_due ON deliveries(next_at) WHERE status IN ('pending','sending');
CREATE INDEX deliveries_user ON deliveries(user_id,scheduled_at DESC);
CREATE TABLE notification_schedules (
  user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, next_at INTEGER NOT NULL, PRIMARY KEY(user_id,kind)
) STRICT;
CREATE INDEX notification_due ON notification_schedules(next_at);
