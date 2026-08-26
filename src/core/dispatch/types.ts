import { createHash } from "node:crypto";
import { z } from "zod";
import { RunnableRoleIdSchema } from "../../agent/roles/types.js";

export const INSTANCE_STATUSES = [
  "CREATED",
  "RUNNING",
  "WAITING_CHILD",
  "WAITING_USER",
  "SUCCEEDED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
] as const;

export const InstanceStatusSchema = z.enum(INSTANCE_STATUSES);
export type InstanceStatus = z.infer<typeof InstanceStatusSchema>;

export const TERMINAL_INSTANCE_STATUSES: readonly InstanceStatus[] = [
  "SUCCEEDED",
  "FAILED",
  "BLOCKED",
  "CANCELLED",
];

export const CRITERION_STATUSES = ["PASSED", "FAILED", "INCONCLUSIVE"] as const;
export const CriterionStatusSchema = z.enum(CRITERION_STATUSES);
export type CriterionStatus = z.infer<typeof CriterionStatusSchema>;

export const BudgetReservationSchema = z.object({
  turns: z.number().int().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  wallMs: z.number().int().nonnegative(),
});
export type BudgetReservation = z.infer<typeof BudgetReservationSchema>;

export const BudgetUsageDeltaSchema = z.object({
  turns: z.number().int().nonnegative().default(0),
  modelCalls: z.number().int().nonnegative().default(0),
  wallMs: z.number().int().nonnegative().default(0),
});
export type BudgetUsageDelta = z.infer<typeof BudgetUsageDeltaSchema>;

export const AgentInstanceResultSchema = z.object({
  finalType: z.string().min(1),
  summary: z.string().min(1),
  evidence: z.array(z.string()).default([]),
  remainingRisks: z.array(z.string()).default([]),
  budgetUsed: BudgetUsageDeltaSchema,
});
export type AgentInstanceResult = z.infer<typeof AgentInstanceResultSchema>;

export const AgentInstanceSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  parentInstanceId: z.string().min(1).nullable(),
  roleId: RunnableRoleIdSchema,
  roleVersion: z.string().min(1),
  objective: z.string().min(1),
  objectiveFingerprint: z.string().min(1),
  depth: z.number().int().nonnegative(),
  status: InstanceStatusSchema,
  routingDecisionId: z.string().min(1).nullable(),
  budgetReserved: BudgetReservationSchema,
  budgetUsed: BudgetUsageDeltaSchema,
  result: AgentInstanceResultSchema.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type AgentInstance = z.infer<typeof AgentInstanceSchema>;

export const RoutingDecisionSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  parentInstanceId: z.string().min(1).nullable(),
  roleId: RunnableRoleIdSchema,
  objectiveFingerprint: z.string().min(1),
  consumedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type RoutingDecision = z.infer<typeof RoutingDecisionSchema>;

export const DispatchAuditSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  parentInstanceId: z.string().min(1).nullable(),
  decision: z.string().min(1),
  code: z.string().min(1),
  reason: z.string().min(1),
  objective: z.string(),
  createdAt: z.iso.datetime(),
});
export type DispatchAudit = z.infer<typeof DispatchAuditSchema>;

export const CriterionResultSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  criterionId: z.string().min(1),
  status: CriterionStatusSchema,
  summary: z.string().min(1),
  difference: z.string().nullable(),
  evidenceIds: z.array(z.string()),
  verifiedBy: z.enum(["COMMAND_VERIFIER", "AGENT_VERIFIER", "UNSUPPORTED"]),
  instanceId: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type CriterionResult = z.infer<typeof CriterionResultSchema>;

export interface CreateRootInstanceInput {
  taskId: string;
  objective: string;
  budget: BudgetReservation;
}

export interface DispatchInstanceRequest {
  taskId: string;
  routingDecisionId: string;
  parentInstanceId: string | null;
  roleId: z.infer<typeof RunnableRoleIdSchema>;
  roleVersion: string;
  objective: string;
  objectiveFingerprint: string;
  depth: number;
  taskAllowedTools: readonly string[];
  parentGrantableTools: readonly string[];
  allowedTools: readonly string[];
  budget: BudgetReservation;
}

export const DISPATCH_REJECTION_CODES = [
  "ROUTING_DECISION_INVALID",
  "ROUTING_DECISION_REPLAYED",
  "TASK_NOT_ACTIVE",
  "PARENT_NOT_ACTIVE",
  "ROLE_NOT_ALLOWED",
  "DEPTH_EXCEEDED",
  "CHILD_LIMIT_EXCEEDED",
  "TASK_CONCURRENCY_EXCEEDED",
  "BUDGET_INSUFFICIENT",
  "OBJECTIVE_CYCLE",
  "TOOL_NOT_ALLOWED",
] as const;

export type DispatchRejectionCode = (typeof DISPATCH_REJECTION_CODES)[number];

export interface DispatchRejection {
  code: DispatchRejectionCode;
  reason: string;
}

export const OBJECTIVE_FINGERPRINT_SALT = "finish-objective-v1";

export function objectiveFingerprint(objective: string): string {
  const normalized = objective.replaceAll(/\s+/gu, " ").trim().toLowerCase();
  return `sha256:${createHash("sha256")
    .update(`${OBJECTIVE_FINGERPRINT_SALT}:${normalized}`)
    .digest("hex")}`;
}
