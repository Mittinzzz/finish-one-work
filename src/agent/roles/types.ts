import { z } from "zod";

export const ROLE_IDS = [
  "orchestrator",
  "explorer",
  "worker",
  "verifier",
  "recovery",
] as const;

export const RUNNABLE_ROLE_IDS = [
  "orchestrator",
  "explorer",
  "worker",
  "verifier",
] as const;

export const RoleIdSchema = z.enum(ROLE_IDS);
export const RunnableRoleIdSchema = z.enum(RUNNABLE_ROLE_IDS);
export type RoleId = z.infer<typeof RoleIdSchema>;
export type RunnableRoleId = z.infer<typeof RunnableRoleIdSchema>;

export const DelegationPolicySchema = z.object({
  enabled: z.boolean(),
  allowedRoles: z.array(RoleIdSchema),
  maxDepth: z.number().int().nonnegative(),
  maxChildren: z.number().int().nonnegative(),
  maxParallelChildren: z.number().int().nonnegative(),
  budgetShareLimit: z.number().min(0).max(1),
});

export const LocalCompletionPolicySchema = z.object({
  requireArtifacts: z.boolean(),
  requireEvidence: z.boolean(),
  requireLocalVerification: z.boolean(),
});

export const AgentRoleDefinitionSchema = z
  .object({
    id: RunnableRoleIdSchema,
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().min(1),
    systemPromptRef: z.string().min(1),
    capabilities: z.array(z.string().min(1)).min(1),
    tools: z.array(z.string().min(1)),
    routing: z.object({
      useWhen: z.array(z.string().min(1)).min(1),
      doNotUseWhen: z.array(z.string().min(1)),
      priority: z.number().int(),
    }),
    runtime: z.object({
      loop: z.literal("react"),
      maxTurns: z.number().int().positive(),
      maxToolCalls: z.number().int().positive(),
    }),
    delegation: DelegationPolicySchema,
    completion: LocalCompletionPolicySchema,
  })
  .superRefine((role, context) => {
    if (!role.delegation.enabled && role.delegation.allowedRoles.length > 0) {
      context.addIssue({
        code: "custom",
        path: ["delegation", "allowedRoles"],
        message: "disabled delegation cannot allow child roles",
      });
    }
    if (role.delegation.maxParallelChildren > role.delegation.maxChildren) {
      context.addIssue({
        code: "custom",
        path: ["delegation", "maxParallelChildren"],
        message: "parallel children cannot exceed total children",
      });
    }
  });

export type DelegationPolicy = z.infer<typeof DelegationPolicySchema>;
export type LocalCompletionPolicy = z.infer<typeof LocalCompletionPolicySchema>;
export type AgentRoleDefinition = z.infer<typeof AgentRoleDefinitionSchema>;
