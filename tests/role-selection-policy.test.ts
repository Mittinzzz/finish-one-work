import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import {
  RoutingContextSchema,
  type RoutingContext,
} from "../src/core/routing/schemas.js";
import {
  RoleSelectionPolicyError,
  validateRoleSelection,
} from "../src/policy/role-selection-policy.js";

const registry = new RoleRegistry();
const allWorkerTools = registry.get("worker").tools;

function routingContext(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return RoutingContextSchema.parse({
    taskId: "task-1",
    taskStatus: "RUNNING",
    parentInstanceId: null,
    parentRoleId: null,
    localObjective: "修复明确的测试失败",
    requiredCapabilities: ["edit", "test"],
    requiresWrite: true,
    unknowns: [],
    hasCandidateArtifact: false,
    verificationStatus: "FAILED",
    progressStatus: "PROGRESSING",
    depth: 0,
    ancestorRoles: ["orchestrator"],
    objectiveFingerprint: "sha256:test",
    remainingBudget: {
      remainingTurns: 30,
      remainingModelCalls: 50,
      remainingMinutes: 45,
      remainingCostUsd: null,
      remainingChildren: 3,
    },
    heldResources: [],
    ...overrides,
  });
}

function workerSelection(overrides: Record<string, unknown> = {}): unknown {
  return {
    decision: "DISPATCH_AGENT",
    roleId: "worker",
    objective: "修复明确的测试失败",
    reason: "修改点与验证方式均已明确",
    expectedOutput: ["代码变更", "测试证据"],
    requestedBudget: { maxTurns: 10, maxMinutes: 10, maxChildren: 1 },
    confidence: 0.9,
    requestedTools: ["fs.read", "fs.edit"],
    ...overrides,
  };
}


describe("RoleSelection policy", () => {
  it("accepts a candidate role and grants only requested tools inside the intersection", () => {
    const validated = validateRoleSelection(
      workerSelection(),
      routingContext(),
      ["worker"],
      registry,
      allWorkerTools,
      ["fs.read", "fs.edit", "shell.run"],
    );
    expect(validated.role.id).toBe("worker");
    expect(validated.allowedTools).toEqual(["fs.read", "fs.edit"]);
  });

  it("rejects unregistered and non-candidate roles", () => {
    expect(() =>
      validateRoleSelection(
        workerSelection({ roleId: "made-up-role" }),
        routingContext(),
        ["worker"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow();

    expect(() =>
      validateRoleSelection(
        workerSelection(),
        routingContext(),
        ["explorer"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow(RoleSelectionPolicyError);
  });

  it("rejects tool requests outside the role-parent-task intersection", () => {
    expect(() =>
      validateRoleSelection(
        workerSelection({ requestedTools: ["fs.edit", "external.write"] }),
        routingContext(),
        ["worker"],
        registry,
        [...allWorkerTools, "external.write"],
        [...allWorkerTools, "external.write"],
      ),
    ).toThrow("requested tools exceed allowed intersection: external.write");
  });

  it("rejects invalid parent delegation, depth, budget and confidence", () => {
    expect(() =>
      validateRoleSelection(
        workerSelection(),
        routingContext({ parentRoleId: "worker", parentInstanceId: "agent-1" }),
        ["worker"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow("worker cannot delegate to worker");

    expect(() =>
      validateRoleSelection(
        workerSelection(),
        routingContext({ depth: 2 }),
        ["worker"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow("delegation depth exceeds MVP limit");

    expect(() =>
      validateRoleSelection(
        workerSelection({
          requestedBudget: { maxTurns: 31, maxMinutes: 10, maxChildren: 1 },
        }),
        routingContext(),
        ["worker"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow("requested turns exceed remaining task budget");

    expect(() =>
      validateRoleSelection(
        workerSelection({ confidence: 0.5 }),
        routingContext(),
        ["worker"],
        registry,
        allWorkerTools,
        allWorkerTools,
      ),
    ).toThrow("worker selection confidence is below 0.6");
  });
});
