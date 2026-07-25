import { z } from "zod";

const CommandVerificationSchema = z.object({
  type: z.literal("command"),
  command: z.string().min(1),
  expectedExitCode: z.number().int().default(0),
});

const FileVerificationSchema = z.object({
  type: z.literal("file"),
  path: z.string().min(1),
  contains: z.string().optional(),
});

const HttpVerificationSchema = z.object({
  type: z.literal("http"),
  url: z.url(),
  expectedStatus: z.number().int().min(100).max(599),
});

const BrowserVerificationSchema = z.object({
  type: z.literal("browser"),
  description: z.string().min(1),
});

const SchemaVerificationSchema = z.object({
  type: z.literal("schema"),
  schemaRef: z.string().min(1),
});

const AgentRubricVerificationSchema = z.object({
  type: z.literal("agent_rubric"),
  rubric: z.string().min(1),
  threshold: z.number().min(0).max(1).default(0.8),
});

const HumanVerificationSchema = z.object({
  type: z.literal("human"),
  instructions: z.string().min(1),
});

export const VerificationSchema = z.discriminatedUnion("type", [
  CommandVerificationSchema,
  FileVerificationSchema,
  HttpVerificationSchema,
  BrowserVerificationSchema,
  SchemaVerificationSchema,
  AgentRubricVerificationSchema,
  HumanVerificationSchema,
]);

export const SuccessCriterionSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  required: z.boolean().default(true),
  verification: VerificationSchema,
});

export const TaskBudgetSchema = z.object({
  maxIterations: z.number().int().positive().default(8),
  maxTurnsPerRun: z.number().int().positive().default(30),
  maxModelCalls: z.number().int().positive().default(50),
  maxWallTimeMinutes: z.number().int().positive().default(45),
  maxCostUsd: z.number().nonnegative().nullable().default(null),
  costWarningUsd: z.number().nonnegative().default(5),
});

export const CompletionContractSchema = z.object({
  version: z.number().int().positive().default(1),
  objective: z.string().min(1),
  successCriteria: z.array(SuccessCriterionSchema).min(1),
  constraints: z.array(z.string().min(1)).default([]),
  budgets: TaskBudgetSchema.optional().transform((value) =>
    TaskBudgetSchema.parse(value ?? {}),
  ),
  acceptanceSource: z.enum(["AUTO_POLICY", "USER"]).default("USER"),
});

export type Verification = z.infer<typeof VerificationSchema>;
export type SuccessCriterion = z.infer<typeof SuccessCriterionSchema>;
export type TaskBudget = z.infer<typeof TaskBudgetSchema>;
export type CompletionContract = z.infer<typeof CompletionContractSchema>;
