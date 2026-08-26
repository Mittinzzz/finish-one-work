-- M4 回滚：删除暂停与恢复相关表
DROP TABLE IF EXISTS run_sessions;
DROP TABLE IF EXISTS run_checkpoints;
DROP TABLE IF EXISTS side_effects;
DROP TABLE IF EXISTS user_requests;
DROP TABLE IF EXISTS react_checkpoints;
