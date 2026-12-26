CREATE TABLE scheduler_health (
  id INTEGER PRIMARY KEY CHECK(id=1),
  last_run_at INTEGER NOT NULL,
  had_error INTEGER NOT NULL CHECK(had_error IN (0,1))
) STRICT;
CREATE INDEX tasks_exact_title ON tasks(user_id,title COLLATE NOCASE) WHERE deleted_at IS NULL;
