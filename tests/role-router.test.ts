import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DeterministicRoleRouter } from "../src/core/routing/role-router.js";
import type { RoutingContext } from "../src/core/routing/schemas.js";

function context(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return {
    taskId: "task-1",
    taskStatus: "RUNNING",
    parentInstanceId: null,
    parentRoleId: null,
    localObjective: "完成局部目标",
    requiredCapabilities: [],
    requiresWrite: false,
    unknowns: [],
    hasCandidateArtifact: false,
    verificationStatus: "NOT_RUN",
    progressStatus: "PROGRESSING",
    depth: 0,
    ancestorRoles: ["orchestrator"],
    objectiveFingerprint: "fingerprint-1",
    remainingBudget: {
      remainingTurns: 10,
      remainingModelCalls: 10,
      remainingMinutes: 10,
      remainingCostUsd: null,
      remainingChildren: 3,
    },
    heldResources: [],
    ...overrides,
  };
}

const allTools = [
  "fs.list",
  "fs.read",
  "fs.search",
  "fs.edit",
  "shell.run",
  "shell.test",
  "shell.readonly",
  "git.status",
  "git.diff",
];

function route(overrides: Parameters<DeterministicRoleRouter["route"]>[0]) {
  return new DeterministicRoleRouter(new RoleRegistry()).route(overrides);
}

describe("DeterministicRoleRouter", () => {
  it("forces unknowns, clear writes and candidate artifacts to the expected roles", () => {
    const explorer = route({
      context: context({ unknowns: ["根因未知"], requiredCapabilities: ["inspect"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
      requiredTools: ["fs.read"],
    });
    expect(explorer.selection?.roleId).toBe("explorer");

    const worker = route({
      context: context({ requiresWrite: true, requiredCapabilities: ["edit"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
      requiredTools: ["fs.edit"],
      hasWriteIsolation: true,
    });
    expect(worker.selection?.roleId).toBe("worker");

    const verifier = route({
      context: context({ hasCandidateArtifact: true, requiredCapabilities: ["verify"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
      requiredTools: ["shell.test"],
    });
    expect(verifier.selection?.roleId).toBe("verifier");
  });

  it("selects a single legal candidate without a model and safely replans multiple candidates", () => {
    const single = route({
      context: context({ requiredCapabilities: ["analyze"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
    });
    expect(single.source).toBe("SINGLE_CANDIDATE");
    expect(single.selection?.roleId).toBe("explorer");

    const multiple = route({
      context: context({ requiredCapabilities: ["inspect"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
    });
    expect(multiple.action).toBe("REPLAN");
    expect(multiple.source).toBe("SAFE_FALLBACK");
    expect(multiple.candidates.length).toBeGreaterThan(1);
  });

  it("returns a safe zero-candidate action", () => {
    const result = route({
      context: context({ requiredCapabilities: ["non-existent-capability"] }),
      taskAllowedTools: allTools,
      parentAllowedTools: allTools,
    });
    expect(result.action).toBe("REPLAN");
    expect(result.candidates).toEqual([]);
    expect(result.rejectedCandidates.every((item) => item.code === "CAPABILITY_MISMATCH")).toBe(true);
  });

  it.each([
    {
      name: "depth",
      expected: "DEPTH_EXCEEDED",
      action: "BLOCKED",
      request: {
        context: context({ depth: 2, requiredCapabilities: ["analyze"] }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
      },
    },
    {
      name: "role whitelist",
      expected: "ROLE_NOT_ALLOWED",
      action: "BLOCKED",
      request: {
        context: context({
          parentInstanceId: "agent-1",
          parentRoleId: "worker",
          requiredCapabilities: ["verify"],
        }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
      },
    },
    {
      name: "child count",
      expected: "CHILD_LIMIT_EXCEEDED",
      action: "BLOCKED",
      request: {
        context: context({
          parentInstanceId: "agent-1",
          parentRoleId: "explorer",
          requiredCapabilities: ["analyze"],
        }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
        activeChildren: 2,
      },
    },
    {
      name: "tool permission",
      expected: "TOOL_NOT_ALLOWED",
      action: "BLOCKED",
      request: {
        context: context({ requiresWrite: true, requiredCapabilities: ["edit"] }),
        taskAllowedTools: allTools.filter((tool) => tool !== "fs.edit"),
        parentAllowedTools: allTools,
        requiredTools: ["fs.edit"],
        hasWriteIsolation: true,
      },
    },
    {
      name: "budget",
      expected: "BUDGET_INSUFFICIENT",
      action: "ASK_USER",
      request: {
        context: context({
          requiredCapabilities: ["analyze"],
          remainingBudget: {
            remainingTurns: 10,
            remainingModelCalls: 10,
            remainingMinutes: 10,
            remainingCostUsd: null,
            remainingChildren: 0,
          },
        }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
      },
    },
    {
      name: "objective cycle",
      expected: "OBJECTIVE_CYCLE",
      action: "BLOCKED",
      request: {
        context: context({ requiredCapabilities: ["analyze"] }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
        activeRoleObjectives: [
          { roleId: "explorer" as const, objectiveFingerprint: "fingerprint-1" },
        ],
      },
    },
    {
      name: "resource conflict",
      expected: "RESOURCE_CONFLICT",
      action: "BLOCKED",
      request: {
        context: context({
          requiresWrite: true,
          requiredCapabilities: ["edit"],
          heldResources: ["target.txt"],
        }),
        taskAllowedTools: allTools,
        parentAllowedTools: allTools,
        requiredTools: ["fs.edit"],
        requestedResources: ["target.txt"],
        hasWriteIsolation: false,
      },
    },
  ])("records a structured rejection for $name", ({ request, expected, action }) => {
    const result = route(request);
    expect(result.action).toBe(action);
    expect(result.rejectedCandidates.map((item) => item.code)).toContain(expected);
  });
});
