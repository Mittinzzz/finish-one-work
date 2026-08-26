CREATE TABLE IF NOT EXISTS agent_instances (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  parent_instance_id TEXT,
  role_id TEXT NOT NULL,
  role_version TEXT NOT NULL,
  objective TEXT NOT NULL,
  objective_fingerprint TEXT NOT NULL,
  depth INTEGER NOT NULL,
  status TEXT NOT NULL,
  routing_decision_id TEXT,
  budget_reserved_turns INTEGER NOT NULL DEFAULT 0,
  budget_reserved_model_calls INTEGER NOT NULL DEFAULT 0,
  budget_reserved_wall_ms INTEGER NOT NULL DEFAULT 0,
  budget_used_turns INTEGER NOT NULL DEFAULT 0,
  budget_used_model_calls INTEGER NOT NULL DEFAULT 0,
  budget_used_wall_ms INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE,
  FOREIGN KEY (parent_instance_id) REFERENCES agent_instances(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS routing_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  parent_instance_id TEXT,
  role_id TEXT NOT NULL,
  objective_fingerprint TEXT NOT NULL,
  consumed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS dispatch_audits (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  parent_instance_id TEXT,
  decision TEXT NOT NULL,
  code TEXT NOT NULL,
  reason TEXT NOT NULL,
  objective TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS criteria_results (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  criterion_id TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  difference TEXT,
  evidence_ids TEXT NOT NULL DEFAULT '[]',
  verified_by TEXT NOT NULL,
  instance_id TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON UPDATE NO ACTION ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS agent_instances_task_id_idx
  ON agent_instances(task_id, status);
CREATE INDEX IF NOT EXISTS agent_instances_parent_idx
  ON agent_instances(parent_instance_id);
CREATE UNIQUE INDEX IF NOT EXISTS routing_decisions_id_idx
  ON routing_decisions(id);
CREATE INDEX IF NOT EXISTS dispatch_audits_task_id_idx
  ON dispatch_audits(task_id, created_at);
CREATE INDEX IF NOT EXISTS criteria_results_task_id_idx
  ON criteria_results(task_id, criterion_id, created_at);
