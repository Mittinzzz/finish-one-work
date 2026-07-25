import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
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

export type TaskRow = typeof tasks.$inferSelect;
export type NewTaskRow = typeof tasks.$inferInsert;
export type TaskEventRow = typeof taskEvents.$inferSelect;
