DROP INDEX IF EXISTS evidence_iteration_id_idx;
DROP INDEX IF EXISTS evidence_task_id_created_at_idx;
DROP INDEX IF EXISTS iterations_task_id_sequence_idx;
DROP TABLE IF EXISTS checkpoints;
DROP TABLE IF EXISTS evidence;
DROP TABLE IF EXISTS iterations;
DELETE FROM finish_migrations WHERE name = '0001_m1_runtime.sql';
