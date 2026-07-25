import { z } from "zod";
import { RunnableRoleIdSchema } from "../../agent/roles/types.js";

export const IterationStatusSchema = z.enum([
  "RUNNING",
  "SUCCEEDED",
  "FAILED",
  "STOPPED",
]);

export const EvidenceStatusSchema = z.enum(["PASSED", "FAILED", "INCONCLUSIVE"]);
export const EvidenceKindSchema = z.enum(["TOOL", "COMMAND", "POLICY", "SYSTEM"]);

export const IterationSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  sequence: z.number().int().positive(),
  roleId: RunnableRoleIdSchema.nullable(),
  action: z.string().min(1),
  status: IterationStatusSchema,
  summary: z.string(),
  startedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});

export const EvidenceSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  iterationId: z.string().min(1).nullable(),
  criterionId: z.string().min(1).nullable(),
  kind: EvidenceKindSchema,
  status: EvidenceStatusSchema,
  summary: z.string().min(1),
  details: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
});

export const CheckpointSchema = z.object({
  taskId: z.string().min(1),
  iterationCount: z.number().int().nonnegative(),
  state: z.record(z.string(), z.unknown()),
  stopReason: z.string().min(1).nullable(),
  updatedAt: z.iso.datetime(),
});

export type IterationStatus = z.infer<typeof IterationStatusSchema>;
export type EvidenceStatus = z.infer<typeof EvidenceStatusSchema>;
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;
export type Iteration = z.infer<typeof IterationSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type Checkpoint = z.infer<typeof CheckpointSchema>;
