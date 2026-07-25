import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { SemanticRoleRouter } from "../src/core/routing/semantic-role-router.js";
import type { RoutingContext } from "../src/core/routing/schemas.js";
import { ModelInvoker } from "../src/runtime/model/model-invoker.js";
import { ModelProviderRegistry } from "../src/runtime/model/provider-registry.js";
import type {
  InternalModelEvent,
  ModelCapabilities,
  ModelProvider,
} from "../src/runtime/model/types.js";

class SequenceProvider implements ModelProvider {
  public readonly id = "openai-compatible" as const;
  public calls = 0;

  public constructor(
    private readonly responses: readonly string[],
    private readonly failure: Error | null = null,
  ) {}

  public capabilities(): Promise<ModelCapabilities> {
    return Promise.resolve({
      toolCalling: true,
      parallelToolCalling: false,
      structuredOutput: false,
      reasoning: false,
      imageInput: false,
      resumableResponse: false,
    });
  }

  public async *stream(): AsyncIterable<InternalModelEvent> {
    await Promise.resolve();
    this.calls += 1;
    if (this.failure) throw this.failure;
    const text = this.responses[this.calls - 1] ?? this.responses.at(-1) ?? "{}";
    yield { type: "TEXT_DELTA", text };
    yield { type: "DONE", finishReason: "stop", providerMetadata: {} };
  }
}

function context(modelCalls = 10): RoutingContext {
  return {
    taskId: "task-1",
    taskStatus: "RUNNING",
    parentInstanceId: null,
    parentRoleId: null,
    localObjective: "调查当前实现并选择最合适角色",
    requiredCapabilities: ["inspect"],
    requiresWrite: false,
    unknowns: [],
    hasCandidateArtifact: false,
    verificationStatus: "NOT_RUN",
    progressStatus: "PROGRESSING",
    depth: 0,
    ancestorRoles: ["orchestrator"],
    objectiveFingerprint: "inspect-1",
    remainingBudget: {
      remainingTurns: 10,
      remainingModelCalls: modelCalls,
      remainingMinutes: 10,
      remainingCostUsd: null,
      remainingChildren: 2,
    },
    heldResources: [],
  };
}

const tools = [
  "fs.list", "fs.read", "fs.search", "fs.edit", "shell.run", "shell.test",
  "shell.readonly", "git.status", "git.diff",
];

function router(provider: SequenceProvider): SemanticRoleRouter {
  return new SemanticRoleRouter(
    new RoleRegistry(),
    new ModelInvoker(new ModelProviderRegistry([provider])),
    { providerId: "openai-compatible", model: "test-model" },
  );
}

describe("SemanticRoleRouter", () => {
  it("accepts a valid model selection only from deterministic candidates", async () => {
    const provider = new SequenceProvider([
      JSON.stringify({
        decision: "DISPATCH_AGENT",
        roleId: "verifier",
        objective: "独立检查现状",
        reason: "需要只读检查",
        expectedOutput: ["检查结果"],
        requestedBudget: { maxTurns: 5, maxMinutes: 5, maxChildren: 0 },
        confidence: 0.9,
        requestedTools: [],
      }),
    ]);
    const result = await router(provider).route({
      context: context(),
      taskAllowedTools: tools,
      parentAllowedTools: tools,
    });
    expect(result.source).toBe("MODEL");
    expect(result.selection?.roleId).toBe("verifier");
    expect(provider.calls).toBe(1);
  });

  it("repairs once, rejects an out-of-candidate role and safely falls back to Explorer", async () => {
    const invalid = JSON.stringify({
      decision: "DISPATCH_AGENT",
      roleId: "orchestrator",
      objective: "扩大到全局任务",
      reason: "越权",
      expectedOutput: ["全部结果"],
      requestedBudget: { maxTurns: 10, maxMinutes: 10, maxChildren: 2 },
      confidence: 1,
      requestedTools: [],
    });
    const provider = new SequenceProvider([invalid, invalid]);
    const result = await router(provider).route({
      context: context(),
      taskAllowedTools: tools,
      parentAllowedTools: tools,
    });
    expect(result.source).toBe("SAFE_FALLBACK");
    expect(result.selection?.roleId).toBe("explorer");
    expect(provider.calls).toBe(2);
  });

  it("does not call a model when semantic selection budget is exhausted", async () => {
    const provider = new SequenceProvider(["{}"]);
    const result = await router(provider).route({
      context: context(0),
      taskAllowedTools: tools,
      parentAllowedTools: tools,
    });
    expect(result.action).toBe("ASK_USER");
    expect(provider.calls).toBe(0);
  });

  it("does not treat a Provider failure as repairable JSON", async () => {
    const provider = new SequenceProvider([], new Error("authentication failed"));
    const result = await router(provider).route({
      context: context(),
      taskAllowedTools: tools,
      parentAllowedTools: tools,
    });
    expect(result.source).toBe("SAFE_FALLBACK");
    expect(result.selection?.roleId).toBe("explorer");
    expect(provider.calls).toBe(1);
  });
});