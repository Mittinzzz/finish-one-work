import { z } from "zod";
import type { RoleRegistry } from "../../agent/roles/registry.js";
import type { RunnableRoleId } from "../../agent/roles/types.js";
import { validateRoleSelection } from "../../policy/role-selection-policy.js";
import type { ModelInvoker } from "../../runtime/model/model-invoker.js";
import type {
  InternalModelMessage,
  ModelProviderId,
} from "../../runtime/model/types.js";
import { RoleSelectionSchema, type RoleSelection } from "./schemas.js";
import {
  DeterministicRoleRouter,
  type RoleRoutingRequest,
  type RoleRoutingResult,
} from "./role-router.js";

export interface SemanticRoleRouterOptions {
  providerId: ModelProviderId;
  model: string;
}

const ROLE_SELECTION_JSON_SCHEMA = z.toJSONSchema(RoleSelectionSchema, {
  target: "draft-7",
  unrepresentable: "any",
});

function parseSelection(text: string): RoleSelection {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const parsed: unknown = JSON.parse(fenced?.[1] ?? trimmed);
  return RoleSelectionSchema.parse(parsed);
}

export class SemanticRoleRouter {
  readonly #deterministic: DeterministicRoleRouter;

  public constructor(
    private readonly registry: RoleRegistry,
    private readonly models: ModelInvoker,
    private readonly options: SemanticRoleRouterOptions,
  ) {
    this.#deterministic = new DeterministicRoleRouter(registry);
  }

  public async route(request: RoleRoutingRequest): Promise<RoleRoutingResult> {
    const base = this.#deterministic.route(request);
    if (base.candidates.length < 2 || base.action !== "REPLAN") {
      return base;
    }
    if (request.context.remainingBudget.remainingModelCalls <= 0) {
      return {
        ...base,
        action: "ASK_USER",
        source: "SAFE_FALLBACK",
        reason: "multiple candidates require semantic selection but model call budget is exhausted",
      };
    }

    const candidateDetails = base.candidates.map((roleId) => {
      const role = this.registry.get(roleId);
      return {
        id: role.id,
        description: role.description,
        capabilities: role.capabilities,
        useWhen: role.routing.useWhen,
        doNotUseWhen: role.routing.doNotUseWhen,
        maxTurns: Math.min(role.runtime.maxTurns, request.context.remainingBudget.remainingTurns),
        maxChildren: Math.min(
          role.delegation.maxChildren,
          request.context.remainingBudget.remainingChildren,
        ),
        allowedTools: role.tools.filter(
          (tool) =>
            request.taskAllowedTools.includes(tool) &&
            request.parentAllowedTools.includes(tool),
        ),
      };
    });
    const messages: InternalModelMessage[] = [
      {
        role: "system",
        content: [
          "你只能从给定候选角色中选择一个角色，不得创建角色或扩大目标、工具、预算。",
          "只返回 RoleSelection JSON，不要使用 Markdown。",
          "requestedTools 必须是当前动作真正需要的最小集合。",
        ].join("\n"),
        toolCalls: [],
      },
      {
        role: "user" as const,
        content: JSON.stringify({
          localObjective: request.context.localObjective,
          requiredCapabilities: request.context.requiredCapabilities,
          requiresWrite: request.context.requiresWrite,
          unknowns: request.context.unknowns,
          remainingBudget: request.context.remainingBudget,
          candidates: candidateDetails,
        }),
        toolCalls: [],
      },
    ];

    let lastError: unknown = null;
    const maxAttempts = Math.min(2, request.context.remainingBudget.remainingModelCalls);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let invocationText: string;
      try {
        const invocation = await this.models.invoke(this.options.providerId, {
          model: this.options.model,
          messages,
          tools: [],
          responseSchema: ROLE_SELECTION_JSON_SCHEMA,
          maxOutputTokens: 1_024,
          temperature: 0,
          timeoutMs: 120_000,
          allowParallelToolCalls: false,
          metadata: {},
        });
        invocationText = invocation.text;
      } catch (error) {
        lastError = error;
        break;
      }
      try {
        const selection = parseSelection(invocationText);
        const validated = validateRoleSelection(
          selection,
          request.context,
          base.candidates,
          this.registry,
          request.taskAllowedTools,
          request.parentAllowedTools,
        );
        return {
          ...base,
          action: "DISPATCH",
          source: "MODEL",
          selection: validated,
          reason: validated.reason,
        };
      } catch (error) {
        lastError = error;
        if (attempt === 0 && maxAttempts > 1) {
          messages.push(
            { role: "assistant", content: invocationText, toolCalls: [] },
            {
              role: "user",
              content: [
                "FORMAT_REPAIR_ONLY: 只修复 RoleSelection JSON。",
                "不得改变候选集合、局部目标或扩大预算/工具。",
                `错误：${error instanceof Error ? error.message : String(error)}`,
              ].join("\n"),
              toolCalls: [],
            },
          );
        }
      }
    }

    if (!request.context.requiresWrite && base.candidates.includes("explorer")) {
      const roleId: RunnableRoleId = "explorer";
      const role = this.registry.get(roleId);
      const selection = validateRoleSelection(
        {
          decision: "DISPATCH_AGENT",
          roleId,
          objective: request.context.localObjective,
          reason: "模型选择无效，安全回退到候选集合中的最小权限 Explorer",
          expectedOutput: ["只读调查结果", "可复查证据"],
          requestedBudget: {
            maxTurns: Math.max(
              1,
              Math.min(8, role.runtime.maxTurns, request.context.remainingBudget.remainingTurns),
            ),
            maxMinutes: Math.max(0.01, Math.min(10, request.context.remainingBudget.remainingMinutes)),
            maxChildren: 0,
          },
          confidence: 1,
          requestedTools: (request.requiredTools ?? []).filter((tool) =>
            role.tools.includes(tool),
          ),
        },
        request.context,
        base.candidates,
        this.registry,
        request.taskAllowedTools,
        request.parentAllowedTools,
      );
      return {
        ...base,
        action: "DISPATCH",
        source: "SAFE_FALLBACK",
        selection,
        reason: selection.reason,
      };
    }

    return {
      ...base,
      action: "REPLAN",
      source: "SAFE_FALLBACK",
      reason: `model role selection failed policy validation: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    };
  }
}
