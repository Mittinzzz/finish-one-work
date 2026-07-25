import { z } from "zod";
import { RunnableRoleIdSchema, RoleIdSchema } from "../../agent/roles/types.js";
import { TaskStatusSchema } from "../task/types.js";

export const BudgetSnapshotSchema = z.object({
  remainingTurns: z.number().int().nonnegative(),
  remainingModelCalls: z.number().int().nonnegative(),
  remainingMinutes: z.number().nonnegative(),
  remainingCostUsd: z.number().nonnegative().nullable(),
  remainingChildren: z.number().int().nonnegative(),
});

export const RoutingContextSchema = z.object({
  taskId: z.string().min(1),
  taskStatus: TaskStatusSchema,
  parentInstanceId: z.string().min(1).nullable(),
  parentRoleId: RunnableRoleIdSchema.nullable(),
  localObjective: z.string().min(1),
  requiredCapabilities: z.array(z.string().min(1)),
  requiresWrite: z.boolean(),
  unknowns: z.array(z.string().min(1)),
  hasCandidateArtifact: z.boolean(),
  verificationStatus: z.enum(["NOT_RUN", "PASSED", "FAILED", "INCONCLUSIVE"]),
  progressStatus: z.enum(["PROGRESSING", "STALLED"]),
  failureClass: z
    .enum([
      "TRANSIENT",
      "ACTION_ERROR",
      "PLAN_ERROR",
      "PERMISSION_REQUIRED",
      "MISSING_INFORMATION",
      "ENVIRONMENT_ERROR",
      "VERIFICATION_FAILED",
      "UNRECOVERABLE",
    ])
    .optional(),
  depth: z.number().int().nonnegative(),
  ancestorRoles: z.array(RoleIdSchema),
  objectiveFingerprint: z.string().min(1),
  remainingBudget: BudgetSnapshotSchema,
  heldResources: z.array(z.string()),
});

export const RequestedRoleBudgetSchema = z.object({
  maxTurns: z.number().int().positive(),
  maxMinutes: z.number().positive(),
  maxChildren: z.number().int().nonnegative(),
});

export const RoleSelectionSchema = z.object({
  decision: z.literal("DISPATCH_AGENT"),
  roleId: RunnableRoleIdSchema,
  objective: z.string().min(1),
  reason: z.string().min(1),
  expectedOutput: z.array(z.string().min(1)).min(1),
  requestedBudget: RequestedRoleBudgetSchema,
  confidence: z.number().min(0).max(1),
  requestedTools: z.array(z.string().min(1)).default([]),
});

export type BudgetSnapshot = z.infer<typeof BudgetSnapshotSchema>;
export type RoutingContext = z.infer<typeof RoutingContextSchema>;
export type RequestedRoleBudget = z.infer<typeof RequestedRoleBudgetSchema>;
export type RoleSelection = z.infer<typeof RoleSelectionSchema>;
