-- M4: 暂停与恢复 —— 持久化 Checkpoint、用户请求队列、副作用账本与 Run 会话
CREATE TABLE IF NOT EXISTS react_checkpoints (
  instance_id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  model_calls INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  messages TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_requests (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  request_type TEXT NOT NULL DEFAULT 'CLARIFICATION',
  question TEXT NOT NULL,
  options TEXT NOT NULL DEFAULT '[]',
  default_suggestion TEXT NOT NULL DEFAULT '',
  answer TEXT,
  status TEXT NOT NULL DEFAULT 'OPEN',
  created_at TEXT NOT NULL,
  answered_at TEXT
);

CREATE TABLE IF NOT EXISTS side_effects (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  summary TEXT NOT NULL,
  executed_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS side_effects_idempotency_key_idx
  ON side_effects (idempotency_key);

CREATE TABLE IF NOT EXISTS run_checkpoints (
  task_id TEXT PRIMARY KEY NOT NULL,
  root_instance_id TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  root_instance_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT
);
