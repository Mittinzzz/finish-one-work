import { z } from "zod";
import { RunnableRoleIdSchema } from "../../agent/roles/types.js";
import { ModelProviderIdSchema, InternalModelMessageSchema, InternalModelUsageSchema } from "../model/types.js";

const CallToolDecisionSchema = z.object({
  decision: z.literal("CALL_TOOL"),
  reason: z.string().min(1),
  expectedProgress: z.string().min(1),
  payload: z.object({
    name: z.string().min(1),
    input: z.record(z.string(), z.unknown()),
  }),
  fallback: z.string().min(1),
});

const DelegationDecisionSchema = z.object({
  decision: z.literal("REQUEST_DELEGATION"),
  reason: z.string().min(1),
  expectedProgress: z.string().min(1),
  payload: z.object({
    objective: z.string().min(1),
    requiredCapabilities: z.array(z.string().min(1)).min(1),
    requiresWrite: z.boolean(),
    hasCandidateArtifact: z.boolean().optional(),
    expectedOutput: z.array(z.string().min(1)).min(1),
  }),
  fallback: z.string().min(1),
});

const ReturnResultDecisionSchema = z.object({
  decision: z.literal("RETURN_RESULT"),
  reason: z.string().min(1),
  expectedProgress: z.string().min(1),
  payload: z.object({
    summary: z.string().min(1),
    evidence: z.array(z.string()).default([]),
    remainingRisks: z.array(z.string()).default([]),
  }),
  fallback: z.string().min(1),
});

const AskUserDecisionSchema = z.object({
  decision: z.literal("ASK_USER"),
  reason: z.string().min(1),
  expectedProgress: z.string().min(1),
  payload: z.object({ question: z.string().min(1) }),
  fallback: z.string().min(1),
});

const StopDecisionSchema = z.object({
  decision: z.literal("STOP"),
  reason: z.string().min(1),
  expectedProgress: z.string().min(1),
  payload: z.object({ status: z.enum(["BLOCKED", "FAILED"]) }),
  fallback: z.string().min(1),
});

export const TurnDecisionSchema = z.discriminatedUnion("decision", [
  CallToolDecisionSchema,
  DelegationDecisionSchema,
  ReturnResultDecisionSchema,
  AskUserDecisionSchema,
  StopDecisionSchema,
]);

export const ReActRunInputSchema = z.object({
  taskId: z.string().min(1),
  instanceId: z.string().min(1),
  iterationId: z.string().min(1),
  roleId: RunnableRoleIdSchema,
  objective: z.string().min(1),
  workspacePath: z.string().min(1),
  providerId: ModelProviderIdSchema,
  model: z.string().min(1),
  allowedTools: z.array(z.string().min(1)),
  allowedRiskLevels: z.array(z.enum(["read", "write", "external", "destructive"])),
  maxTurns: z.number().int().positive(),
  maxToolCalls: z.number().int().nonnegative(),
  maxModelCalls: z.number().int().positive(),
  messages: z.array(InternalModelMessageSchema).default([]),
  mode: z.enum(["standard", "recovery"]).optional(),
  shouldAbort: z.custom<() => boolean>().optional(),
  executedEffectKeys: z.array(z.string().min(1)).optional(),
});

export const ReActCheckpointSchema = z.object({
  taskId: z.string().min(1),
  instanceId: z.string().min(1),
  roleId: RunnableRoleIdSchema,
  turn: z.number().int().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  messages: z.array(InternalModelMessageSchema),
  updatedAt: z.iso.datetime(),
});

export const AgentEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("TURN_STARTED"), turn: z.number().int().positive() }),
  z.object({
    type: z.literal("MODEL_FINISHED"),
    turn: z.number().int().positive(),
    usage: InternalModelUsageSchema.nullable(),
    degradations: z.array(z.string()),
  }),
  z.object({
    type: z.literal("DECISION"),
    turn: z.number().int().positive(),
    decision: TurnDecisionSchema,
    repaired: z.boolean(),
  }),
  z.object({
    type: z.literal("TOOL_FINISHED"),
    turn: z.number().int().positive(),
    toolName: z.string().min(1),
    ok: z.boolean(),
    observation: z.string(),
    artifactId: z.string().min(1).nullable(),
  }),
  z.object({
    type: z.literal("TOOL_REJECTED"),
    turn: z.number().int().nonnegative(),
    toolName: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.object({
    type: z.literal("DELEGATION_REQUESTED"),
    turn: z.number().int().positive(),
    payload: DelegationDecisionSchema.shape.payload,
  }),
  z.object({
    type: z.literal("CHECKPOINT_SAVED"),
    turn: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("RESULT"),
    turn: z.number().int().positive(),
    payload: ReturnResultDecisionSchema.shape.payload,
  }),
  z.object({
    type: z.literal("ASK_USER"),
    turn: z.number().int().positive(),
    question: z.string().min(1),
  }),
  z.object({
    type: z.literal("STOPPED"),
    turn: z.number().int().nonnegative(),
    reason: z.string().min(1),
    status: z.enum(["BLOCKED", "FAILED"]),
  }),
]);

export type TurnDecision = z.infer<typeof TurnDecisionSchema>;
export type ReActRunInput = z.infer<typeof ReActRunInputSchema>;
export type ReActCheckpoint = z.infer<typeof ReActCheckpointSchema>;
export type AgentEvent = z.infer<typeof AgentEventSchema>;
