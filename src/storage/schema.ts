import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { RunnableRoleId } from "../agent/roles/types.js";
import type { CriterionStatus, InstanceStatus } from "../core/dispatch/types.js";
import type { Checkpoint, Evidence, Iteration } from "../core/runtime/types.js";
import type { CompletionContract } from "../core/task/completion-contract.js";
import type { PlanStep, TaskStatus } from "../core/task/types.js";

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  objective: text("objective").notNull(),
  status: text("status").$type<TaskStatus>().notNull(),
  workspacePath: text("workspace_path").notNull(),
  completionContract: text("completion_contract", { mode: "json" })
    .$type<CompletionContract>()
    .notNull(),
  currentPlan: text("current_plan", { mode: "json" }).$type<PlanStep[]>().notNull(),
  iterationCount: integer("iteration_count").notNull().default(0),
  progressScore: integer("progress_score").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const taskEvents = sqliteTable("task_events", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  payload: text("payload", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  createdAt: text("created_at").notNull(),
});

export const iterations = sqliteTable(
  "iterations",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    roleId: text("role_id").$type<RunnableRoleId>(),
    action: text("action").notNull(),
    status: text("status").$type<Iteration["status"]>().notNull(),
    summary: text("summary").notNull().default(""),
    startedAt: text("started_at").notNull(),
    completedAt: text("completed_at"),
  },
  (table) => [uniqueIndex("iterations_task_id_sequence_idx").on(table.taskId, table.sequence)],
);

export const evidence = sqliteTable("evidence", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  iterationId: text("iteration_id").references(() => iterations.id, {
    onDelete: "set null",
  }),
  criterionId: text("criterion_id"),
  kind: text("kind").$type<Evidence["kind"]>().notNull(),
  status: text("status").$type<Evidence["status"]>().notNull(),
  summary: text("summary").notNull(),
  details: text("details", { mode: "json" })
    .$type<Record<string, unknown>>()
    .notNull(),
  createdAt: text("created_at").notNull(),
});

export const checkpoints = sqliteTable("checkpoints", {
  taskId: text("task_id")
    .primaryKey()
    .references(() => tasks.id, { onDelete: "cascade" }),
  iterationCount: integer("iteration_count").notNull(),
  state: text("state", { mode: "json" })
    .$type<Record<string, unknown>>()
    .notNull(),
  stopReason: text("stop_reason"),
  updatedAt: text("updated_at").notNull(),
});

export const agentInstances = sqliteTable("agent_instances", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  parentInstanceId: text("parent_instance_id"),
  roleId: text("role_id").$type<RunnableRoleId>().notNull(),
  roleVersion: text("role_version").notNull(),
  objective: text("objective").notNull(),
  objectiveFingerprint: text("objective_fingerprint").notNull(),
  depth: integer("depth").notNull(),
  status: text("status").$type<InstanceStatus>().notNull(),
  routingDecisionId: text("routing_decision_id"),
  budgetReservedTurns: integer("budget_reserved_turns").notNull().default(0),
  budgetReservedModelCalls: integer("budget_reserved_model_calls").notNull().default(0),
  budgetReservedWallMs: integer("budget_reserved_wall_ms").notNull().default(0),
  budgetUsedTurns: integer("budget_used_turns").notNull().default(0),
  budgetUsedModelCalls: integer("budget_used_model_calls").notNull().default(0),
  budgetUsedWallMs: integer("budget_used_wall_ms").notNull().default(0),
  result: text("result", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
});

export const routingDecisions = sqliteTable("routing_decisions", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  parentInstanceId: text("parent_instance_id"),
  roleId: text("role_id").$type<RunnableRoleId>().notNull(),
  objectiveFingerprint: text("objective_fingerprint").notNull(),
  consumedAt: text("consumed_at"),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const dispatchAudits = sqliteTable("dispatch_audits", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  parentInstanceId: text("parent_instance_id"),
  decision: text("decision").notNull(),
  code: text("code").notNull(),
  reason: text("reason").notNull(),
  objective: text("objective").notNull().default(""),
  createdAt: text("created_at").notNull(),
});

export const criteriaResults = sqliteTable("criteria_results", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  criterionId: text("criterion_id").notNull(),
  status: text("status").$type<CriterionStatus>().notNull(),
  summary: text("summary").notNull(),
  difference: text("difference"),
  evidenceIds: text("evidence_ids", { mode: "json" })
    .$type<string[]>()
    .notNull(),
  verifiedBy: text("verified_by").notNull(),
  instanceId: text("instance_id"),
  createdAt: text("created_at").notNull(),
});

export type TaskRow = typeof tasks.$inferSelect;
export type NewTaskRow = typeof tasks.$inferInsert;
export type TaskEventRow = typeof taskEvents.$inferSelect;
export type IterationRow = typeof iterations.$inferSelect;
export type EvidenceRow = typeof evidence.$inferSelect;
export type CheckpointRow = typeof checkpoints.$inferSelect;
export type CheckpointState = Checkpoint["state"];
export type AgentInstanceRow = typeof agentInstances.$inferSelect;
export type RoutingDecisionRow = typeof routingDecisions.$inferSelect;
export type DispatchAuditRow = typeof dispatchAudits.$inferSelect;
export type CriteriaResultRow = typeof criteriaResults.$inferSelect;
