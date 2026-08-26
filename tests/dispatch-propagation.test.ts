import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DispatchService } from "../src/core/dispatch/dispatch-service.js";
import { objectiveFingerprint } from "../src/core/dispatch/types.js";
import { TaskService } from "../src/core/task/task-service.js";
import { DispatchRepository } from "../src/storage/dispatch-repository.js";
import { openDatabase } from "../src/storage/database.js";
import { TaskRepository } from "../src/storage/task-repository.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { listFilesTool } from "../src/tools/filesystem/list-files-tool.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";
import { searchFilesTool } from "../src/tools/filesystem/search-files-tool.js";
import { gitDiffTool } from "../src/tools/git/git-diff-tool.js";
import { gitStatusTool } from "../src/tools/git/git-status-tool.js";
import { allowedCommandTool } from "../src/tools/shell/allowed-command-tool.js";
import { webFetchTool } from "../src/tools/web/web-fetch-tool.js";
import { webSearchTool } from "../src/tools/web/web-search-tool.js";

const TASK_TOOLS = [
  "fs.list",
  "fs.read",
  "fs.search",
  "fs.edit",
  "shell.run",
  "git.status",
  "git.diff",
  "web.search",
  "web.fetch",
] as const;

function createService(): {
  dispatch: DispatchService;
  taskId: string;
  rootInstanceId: string;
  roles: RoleRegistry;
  close(): void;
} {
  const database = openDatabase({ databasePath: ":memory:" });
  const tasks = new TaskService(new TaskRepository(database.db));
  const task = tasks.create({
    title: "预算传播测试",
    objective: "让测试通过",
    workspacePath: "/workspace",
    completionContract: {
      objective: "让测试通过",
      successCriteria: [
        {
          id: "criterion-1",
          description: "测试通过",
          verification: { type: "command", command: "true" },
        },
      ],
      acceptanceSource: "USER",
    },
  });
  tasks.transition(task.id, "READY");
  tasks.transition(task.id, "RUNNING");
  const roles = new RoleRegistry();
  const dispatch = new DispatchService(
    new DispatchRepository(database.db),
    roles,
    new ToolRegistry([
      editFileTool,
      listFilesTool,
      readFileTool,
      searchFilesTool,
      allowedCommandTool,
      gitStatusTool,
      gitDiffTool,
      webSearchTool,
      webFetchTool,
    ]),
  );
  const root = dispatch.createRootInstance({
    taskId: task.id,
    objective: "让测试通过",
    budget: { turns: 100, modelCalls: 100, wallMs: 100_000 },
  });
  dispatch.transition(root.id, "RUNNING");
  dispatch.transition(root.id, "WAITING_CHILD");
  return {
    dispatch,
    taskId: task.id,
    rootInstanceId: root.id,
    roles,
    close: () => database.close(),
  };
}

function dispatchChild(
  harness: ReturnType<typeof createService>,
  input: {
    parentInstanceId: string;
    roleId: "explorer" | "worker" | "verifier";
    objective: string;
    depth: number;
    budget: { turns: number; modelCalls: number; wallMs: number };
    allowedTools?: readonly string[];
  },
): string {
  const decision = harness.dispatch.authorize({
    taskId: harness.taskId,
    parentInstanceId: input.parentInstanceId,
    roleId: input.roleId,
    objective: input.objective,
  });
  const { instance } = harness.dispatch.dispatch({
    taskId: harness.taskId,
    routingDecisionId: decision.id,
    parentInstanceId: input.parentInstanceId,
    roleId: input.roleId,
    roleVersion: harness.roles.get(input.roleId).version,
    objective: input.objective,
    objectiveFingerprint: objectiveFingerprint(input.objective),
    depth: input.depth,
    taskAllowedTools: TASK_TOOLS,
    parentGrantableTools: TASK_TOOLS,
    allowedTools: input.allowedTools ?? ["fs.read", "fs.list"],
    budget: input.budget,
  });
  return instance.id;
}

describe("parent-child budget propagation", () => {
  it("reserves child budget from the parent, returns unused budget on settle, and books usage into ancestors", () => {
    const harness = createService();
    try {
      const childId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "worker",
        objective: "修复登录模块",
        depth: 1,
        budget: { turns: 20, modelCalls: 20, wallMs: 20_000 },
      });
      const child = harness.dispatch.getInstance(childId);
      expect(child?.budgetReserved.turns).toBe(20);
      expect(child?.budgetReserved.modelCalls).toBe(20);

      harness.dispatch.transition(childId, "RUNNING");
      const used = harness.dispatch.consume(childId, {
        turns: 5,
        modelCalls: 6,
        wallMs: 4_000,
      });
      expect(used).toEqual({ turns: 5, modelCalls: 6, wallMs: 4_000 });

      harness.dispatch.transition(childId, "SUCCEEDED");
      harness.dispatch.settle(childId, {
        finalType: "RESULT",
        summary: "已修复",
        evidence: [],
        remainingRisks: [],
        budgetUsed: { turns: 5, modelCalls: 6, wallMs: 4_000 },
      });

      const settledChild = harness.dispatch.getInstance(childId);
      expect(settledChild?.budgetUsed).toEqual({
        turns: 5,
        modelCalls: 6,
        wallMs: 4_000,
      });
      expect(settledChild?.budgetReserved.turns).toBe(5);
      expect(settledChild?.budgetReserved.modelCalls).toBe(6);

      const root = harness.dispatch.getInstance(harness.rootInstanceId);
      expect(root?.budgetUsed).toEqual({ turns: 5, modelCalls: 6, wallMs: 4_000 });
      expect(harness.dispatch.taskUsage(harness.taskId)).toEqual({
        turns: 5,
        modelCalls: 6,
        wallMs: 4_000,
      });
      expect(harness.dispatch.remainingBudget(harness.rootInstanceId).turns).toBe(95);
    } finally {
      harness.close();
    }
  });

  it("propagates grandchild usage through every ancestor to the task ledger", () => {
    const harness = createService();
    try {
      const childId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer",
        objective: "调查失败原因",
        depth: 1,
        budget: { turns: 20, modelCalls: 20, wallMs: 20_000 },
      });
      harness.dispatch.transition(childId, "RUNNING");
      harness.dispatch.transition(childId, "WAITING_CHILD");

      const grandchildId = dispatchChild(harness, {
        parentInstanceId: childId,
        roleId: "explorer",
        objective: "更窄的只读调查",
        depth: 2,
        budget: { turns: 10, modelCalls: 10, wallMs: 10_000 },
      });
      harness.dispatch.transition(grandchildId, "RUNNING");
      harness.dispatch.consume(grandchildId, {
        turns: 3,
        modelCalls: 3,
        wallMs: 3_000,
      });
      harness.dispatch.transition(grandchildId, "SUCCEEDED");
      harness.dispatch.settle(grandchildId, {
        finalType: "RESULT",
        summary: "找到线索",
        evidence: [],
        remainingRisks: [],
        budgetUsed: { turns: 3, modelCalls: 3, wallMs: 3_000 },
      });

      const childAfterGrandchild = harness.dispatch.getInstance(childId);
      expect(childAfterGrandchild?.budgetUsed).toEqual({
        turns: 3,
        modelCalls: 3,
        wallMs: 3_000,
      });

      harness.dispatch.transition(childId, "RUNNING");
      harness.dispatch.consume(childId, { turns: 2, modelCalls: 2, wallMs: 2_000 });
      harness.dispatch.transition(childId, "SUCCEEDED");
      harness.dispatch.settle(childId, {
        finalType: "RESULT",
        summary: "调查完成",
        evidence: [],
        remainingRisks: [],
        budgetUsed: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      });

      const root = harness.dispatch.getInstance(harness.rootInstanceId);
      expect(root?.budgetUsed).toEqual({ turns: 5, modelCalls: 5, wallMs: 5_000 });
      expect(harness.dispatch.taskUsage(harness.taskId)).toEqual({
        turns: 5,
        modelCalls: 5,
        wallMs: 5_000,
      });
    } finally {
      harness.close();
    }
  });

  it("caps child reservations by the parent delegation share limit", () => {
    const harness = createService();
    try {
      const childId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "worker",
        objective: "超额预算请求",
        depth: 1,
        budget: { turns: 100, modelCalls: 100, wallMs: 100_000 },
      });
      const child = harness.dispatch.getInstance(childId);
      expect(child?.budgetReserved.turns).toBeLessThanOrEqual(80);
      expect(child?.budgetReserved.modelCalls).toBeLessThanOrEqual(80);
    } finally {
      harness.close();
    }
  });
});

describe("cancellation propagation", () => {
  it("cancels every active descendant when the root task is cancelled", () => {
    const harness = createService();
    try {
      const childId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer",
        objective: "父层调查",
        depth: 1,
        budget: { turns: 10, modelCalls: 10, wallMs: 10_000 },
      });
      harness.dispatch.transition(childId, "RUNNING");
      harness.dispatch.transition(childId, "WAITING_CHILD");
      const grandchildId = dispatchChild(harness, {
        parentInstanceId: childId,
        roleId: "explorer",
        objective: "孙层调查",
        depth: 2,
        budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      });
      harness.dispatch.transition(grandchildId, "RUNNING");

      harness.dispatch.cancelTask(harness.taskId);

      const instances = harness.dispatch.listTaskInstances(harness.taskId);
      const statuses = new Map(instances.map((instance) => [instance.roleId, instance.status]));
      expect(statuses.get("orchestrator")).toBe("CANCELLED");
      expect(statuses.get("explorer")).toBe("CANCELLED");
      expect(harness.dispatch.cancellationRequested(grandchildId)).toBe(true);
      expect(harness.dispatch.cancellationRequested(childId)).toBe(true);
      expect(
        harness.dispatch.listAudits(harness.taskId).some((a) => a.decision === "TASK_CANCELLED"),
      ).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("cancels only the descendants of a cancelled instance", () => {
    const harness = createService();
    try {
      const childId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer",
        objective: "将被取消的分支",
        depth: 1,
        budget: { turns: 10, modelCalls: 10, wallMs: 10_000 },
      });
      harness.dispatch.transition(childId, "RUNNING");
      harness.dispatch.transition(childId, "WAITING_CHILD");
      const grandchildId = dispatchChild(harness, {
        parentInstanceId: childId,
        roleId: "explorer",
        objective: "分支内的孙实例",
        depth: 2,
        budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      });
      harness.dispatch.transition(grandchildId, "RUNNING");
      const siblingId = dispatchChild(harness, {
        parentInstanceId: harness.rootInstanceId,
        roleId: "verifier",
        objective: "不受影响的兄弟分支",
        depth: 1,
        budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      });
      harness.dispatch.transition(siblingId, "RUNNING");

      harness.dispatch.cancelInstance(childId);

      expect(harness.dispatch.getInstance(childId)?.status).toBe("CANCELLED");
      expect(harness.dispatch.getInstance(grandchildId)?.status).toBe("CANCELLED");
      expect(harness.dispatch.getInstance(siblingId)?.status).toBe("RUNNING");
      expect(harness.dispatch.cancellationRequested(grandchildId)).toBe(true);
      expect(harness.dispatch.cancellationRequested(siblingId)).toBe(false);
    } finally {
      harness.close();
    }
  });
});
