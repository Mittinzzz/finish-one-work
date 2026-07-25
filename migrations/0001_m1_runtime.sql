CREATE TABLE IF NOT EXISTS iterations (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  role_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS evidence (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  iteration_id TEXT,
  criterion_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE,
  FOREIGN KEY (iteration_id) REFERENCES iterations(id) ON UPDATE NO ACTION ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS checkpoints (
  task_id TEXT PRIMARY KEY NOT NULL,
  iteration_count INTEGER NOT NULL,
  state TEXT NOT NULL,
  stop_reason TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS iterations_task_id_sequence_idx
  ON iterations(task_id, sequence);
CREATE INDEX IF NOT EXISTS evidence_task_id_created_at_idx
  ON evidence(task_id, created_at);
CREATE INDEX IF NOT EXISTS evidence_iteration_id_idx
  ON evidence(iteration_id);
