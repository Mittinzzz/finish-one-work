import { z } from "zod";
import { CompletionContractSchema } from "./completion-contract.js";

export const TASK_STATUSES = [
  "DRAFT",
  "READY",
  "RUNNING",
  "VERIFYING",
  "WAITING_USER",
  "PAUSED",
  "BLOCKED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PlanStepSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  status: z.enum(["PENDING", "RUNNING", "COMPLETED", "FAILED", "SKIPPED"]),
});

export const TaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  status: TaskStatusSchema,
  workspacePath: z.string().min(1),
  completionContract: CompletionContractSchema,
  currentPlan: z.array(PlanStepSchema),
  iterationCount: z.number().int().nonnegative(),
  progressScore: z.number().min(0).max(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type PlanStep = z.infer<typeof PlanStepSchema>;
export type Task = z.infer<typeof TaskSchema>;
