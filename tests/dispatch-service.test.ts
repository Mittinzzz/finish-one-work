import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DispatchRejectedError, DispatchService } from "../src/core/dispatch/dispatch-service.js";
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
import { readonlyCommandTool } from "../src/tools/shell/readonly-command-tool.js";
import { testCommandTool } from "../src/tools/shell/test-command-tool.js";
import { webFetchTool } from "../src/tools/web/web-fetch-tool.js";
import { webSearchTool } from "../src/tools/web/web-search-tool.js";

const TASK_TOOLS = [
  "fs.list",
  "fs.read",
  "fs.search",
  "fs.edit",
  "shell.run",
  "shell.test",
  "shell.readonly",
  "git.status",
  "git.diff",
  "web.search",
  "web.fetch",
] as const;

function toolRegistry(): ToolRegistry {
  return new ToolRegistry([
    editFileTool,
    listFilesTool,
    readFileTool,
    searchFilesTool,
    allowedCommandTool,
    readonlyCommandTool,
    testCommandTool,
    gitStatusTool,
    gitDiffTool,
    webSearchTool,
    webFetchTool,
  ]);
}

interface ServiceHarness {
  dispatch: DispatchService;
  tasks: TaskService;
  taskId: string;
  roles: RoleRegistry;
  rootInstanceId: string;
  close(): void;
}

function createService(): ServiceHarness {
  const database = openDatabase({ databasePath: ":memory:" });
  const tasks = new TaskService(new TaskRepository(database.db));
  const task = tasks.create({
    title: "递归派发测试",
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
    toolRegistry(),
  );
  const root = dispatch.createRootInstance({
    taskId: task.id,
    objective: "让测试通过",
    budget: { turns: 100, modelCalls: 100, wallMs: 100_000 },
  });
  dispatch.transition(root.id, "RUNNING");
  return {
    dispatch,
    tasks,
    taskId: task.id,
    roles,
    rootInstanceId: root.id,
    close: () => database.close(),
  };
}

interface DispatchOverrides {
  parentInstanceId?: string | null;
  roleId?: "explorer" | "worker" | "verifier";
  objective?: string;
  depth?: number;
  allowedTools?: readonly string[];
  budget?: { turns: number; modelCalls: number; wallMs: number };
}

function authorizedDispatch(
  harness: ServiceHarness,
  overrides: DispatchOverrides = {},
): ReturnType<DispatchService["dispatch"]> {
  const roleId = overrides.roleId ?? "worker";
  const objective = overrides.objective ?? "修复模块失败测试";
  const parentInstanceId = overrides.parentInstanceId ?? harness.rootInstanceId;
  const decision = harness.dispatch.authorize({
    taskId: harness.taskId,
    parentInstanceId,
    roleId,
    objective,
  });
  return harness.dispatch.dispatch({
    taskId: harness.taskId,
    routingDecisionId: decision.id,
    parentInstanceId,
    roleId,
    roleVersion: harness.roles.get(roleId).version,
    objective,
    objectiveFingerprint: objectiveFingerprint(objective),
    depth: overrides.depth ?? 1,
    taskAllowedTools: TASK_TOOLS,
    parentGrantableTools: TASK_TOOLS,
    allowedTools:
      overrides.allowedTools ?? ["fs.read", "fs.list", "fs.search", "fs.edit", "shell.run"],
    budget: overrides.budget ?? { turns: 10, modelCalls: 10, wallMs: 10_000 },
  });
}

function expectRejection(
  harness: ServiceHarness,
  overrides: DispatchOverrides,
  code: string,
): void {
  try {
    authorizedDispatch(harness, overrides);
    throw new Error(`expected dispatch rejection ${code}`);
  } catch (error) {
    if (!(error instanceof DispatchRejectedError)) throw error;
    expect(error.rejection.code).toBe(code);
    const audits = harness.dispatch.listAudits(harness.taskId);
    expect(
      audits.some(
        (audit) => audit.decision === "DISPATCH_REJECTED" && audit.code === code,
      ),
    ).toBe(true);
  }
}

describe("DispatchService authorization", () => {
  it("dispatches a legal worker child from the root orchestrator and audits it", () => {
    const harness = createService();
    try {
      const { instance, grantedBudget } = authorizedDispatch(harness);
      expect(instance.roleId).toBe("worker");
      expect(instance.depth).toBe(1);
      expect(instance.status).toBe("CREATED");
      expect(instance.parentInstanceId).toBe(harness.rootInstanceId);
      expect(grantedBudget.turns).toBeGreaterThan(0);
      expect(
        harness.dispatch.listAudits(harness.taskId).some((a) => a.decision === "INSTANCE_DISPATCHED"),
      ).toBe(true);
    } finally {
      harness.close();
    }
  });

  it("rejects a worker dispatching another worker and records an audit", () => {
    const harness = createService();
    try {
      harness.dispatch.transition(harness.rootInstanceId, "WAITING_CHILD");
      const worker = authorizedDispatch(harness).instance;
      harness.dispatch.transition(worker.id, "RUNNING");
      harness.dispatch.transition(worker.id, "WAITING_CHILD");
      expectRejection(
        harness,
        {
          parentInstanceId: worker.id,
          roleId: "worker",
          objective: "另一个写任务",
          allowedTools: ["fs.read", "fs.edit", "shell.run"],
        },
        "ROLE_NOT_ALLOWED",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects a verifier dispatching a write role and records an audit", () => {
    const harness = createService();
    try {
      harness.dispatch.transition(harness.rootInstanceId, "WAITING_CHILD");
      const verifier = authorizedDispatch(harness, {
        roleId: "verifier",
        objective: "独立验证候选产物",
        allowedTools: ["fs.read", "fs.list", "shell.test"],
      }).instance;
      harness.dispatch.transition(verifier.id, "RUNNING");
      harness.dispatch.transition(verifier.id, "WAITING_CHILD");
      expectRejection(
        harness,
        {
          parentInstanceId: verifier.id,
          roleId: "worker",
          objective: "修改被验证产物",
          allowedTools: ["fs.read", "fs.edit", "shell.run"],
        },
        "ROLE_NOT_ALLOWED",
      );
    } finally {
      harness.close();
    }
  });

  it("allows a verifier to dispatch a read-only explorer", () => {
    const harness = createService();
    try {
      const verifier = authorizedDispatch(harness, {
        roleId: "verifier",
        objective: "独立验证候选产物",
        allowedTools: ["fs.read", "fs.list", "shell.test"],
      }).instance;
      harness.dispatch.transition(verifier.id, "RUNNING");
      harness.dispatch.transition(verifier.id, "WAITING_CHILD");
      const explorer = authorizedDispatch(harness, {
        parentInstanceId: verifier.id,
        roleId: "explorer",
        objective: "查找验证所需的只读证据",
        depth: 2,
        allowedTools: ["fs.read", "fs.list", "fs.search"],
      }).instance;
      expect(explorer.roleId).toBe("explorer");
      expect(explorer.depth).toBe(2);
    } finally {
      harness.close();
    }
  });

  it("rejects dispatches beyond the maximum depth", () => {
    const harness = createService();
    try {
      harness.dispatch.transition(harness.rootInstanceId, "WAITING_CHILD");
      const explorer = authorizedDispatch(harness, {
        roleId: "explorer",
        objective: "第一层调查",
        allowedTools: ["fs.read", "fs.list"],
      }).instance;
      harness.dispatch.transition(explorer.id, "RUNNING");
      harness.dispatch.transition(explorer.id, "WAITING_CHILD");
      expectRejection(
        harness,
        {
          parentInstanceId: explorer.id,
          roleId: "explorer",
          objective: "更深的第三层调查",
          depth: 3,
          allowedTools: ["fs.read", "fs.list"],
        },
        "DEPTH_EXCEEDED",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects dispatch when the parent reached its child limit", () => {
    const harness = createService();
    try {
      harness.dispatch.transition(harness.rootInstanceId, "WAITING_CHILD");
      for (let index = 0; index < 3; index += 1) {
        const child = authorizedDispatch(harness, {
          roleId: "explorer",
          objective: `调查目标 ${index + 1}`,
          allowedTools: ["fs.read", "fs.list"],
        }).instance;
        harness.dispatch.transition(child.id, "RUNNING");
        harness.dispatch.transition(child.id, "SUCCEEDED");
      }
      expectRejection(
        harness,
        {
          roleId: "explorer",
          objective: "第四个超限的调查目标",
          allowedTools: ["fs.read", "fs.list"],
        },
        "CHILD_LIMIT_EXCEEDED",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects dispatch when task concurrency limit is reached", () => {
    const database = openDatabase({ databasePath: ":memory:" });
    try {
      const tasks = new TaskService(new TaskRepository(database.db));
      const task = tasks.create({
        title: "并发上限",
        objective: "并发上限任务",
        workspacePath: "/workspace",
        completionContract: {
          objective: "并发上限任务",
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
        toolRegistry(),
        { taskMaxConcurrentInstances: 1 },
      );
      const root = dispatch.createRootInstance({
        taskId: task.id,
        objective: "并发上限任务",
        budget: { turns: 100, modelCalls: 100, wallMs: 100_000 },
      });
      dispatch.transition(root.id, "RUNNING");
      dispatch.transition(root.id, "WAITING_CHILD");
      const first = dispatch.dispatch({
        taskId: task.id,
        routingDecisionId: dispatch.authorize({
          taskId: task.id,
          parentInstanceId: root.id,
          roleId: "explorer",
          objective: "并发调查 A",
        }).id,
        parentInstanceId: root.id,
        roleId: "explorer",
        roleVersion: roles.get("explorer").version,
        objective: "并发调查 A",
        objectiveFingerprint: objectiveFingerprint("并发调查 A"),
        depth: 1,
        taskAllowedTools: TASK_TOOLS,
        parentGrantableTools: TASK_TOOLS,
        allowedTools: ["fs.read", "fs.list"],
        budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      }).instance;
      dispatch.transition(first.id, "RUNNING");
      try {
        dispatch.dispatch({
          taskId: task.id,
          routingDecisionId: dispatch.authorize({
            taskId: task.id,
            parentInstanceId: root.id,
            roleId: "explorer",
            objective: "并发调查 B",
          }).id,
          parentInstanceId: root.id,
          roleId: "explorer",
          roleVersion: roles.get("explorer").version,
          objective: "并发调查 B",
          objectiveFingerprint: objectiveFingerprint("并发调查 B"),
          depth: 1,
          taskAllowedTools: TASK_TOOLS,
          parentGrantableTools: TASK_TOOLS,
          allowedTools: ["fs.read", "fs.list"],
          budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
        });
        throw new Error("expected TASK_CONCURRENCY_EXCEEDED");
      } catch (error) {
        if (!(error instanceof DispatchRejectedError)) throw error;
        expect(error.rejection.code).toBe("TASK_CONCURRENCY_EXCEEDED");
      }
      expect(
        dispatch.listAudits(task.id).some((audit) => audit.code === "TASK_CONCURRENCY_EXCEEDED"),
      ).toBe(true);
    } finally {
      database.close();
    }
  });

  it("rejects a routing decision replay", () => {
    const harness = createService();
    try {
      const decision = harness.dispatch.authorize({
        taskId: harness.taskId,
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer",
        objective: "一次性凭证目标",
      });
      const request = {
        taskId: harness.taskId,
        routingDecisionId: decision.id,
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer" as const,
        roleVersion: harness.roles.get("explorer").version,
        objective: "一次性凭证目标",
        objectiveFingerprint: objectiveFingerprint("一次性凭证目标"),
        depth: 1,
        taskAllowedTools: TASK_TOOLS,
        parentGrantableTools: TASK_TOOLS,
        allowedTools: ["fs.read", "fs.list"],
        budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
      };
      const first = harness.dispatch.dispatch(request);
      expect(first.instance.roleId).toBe("explorer");
      expect(() => harness.dispatch.dispatch(request)).toThrow(DispatchRejectedError);
      try {
        harness.dispatch.dispatch(request);
      } catch (error) {
        expect((error as DispatchRejectedError).rejection.code).toBe(
          "ROUTING_DECISION_REPLAYED",
        );
      }
    } finally {
      harness.close();
    }
  });

  it("rejects a routing decision bound to a different objective", () => {
    const harness = createService();
    try {
      const decision = harness.dispatch.authorize({
        taskId: harness.taskId,
        parentInstanceId: harness.rootInstanceId,
        roleId: "explorer",
        objective: "凭证声明的目标",
      });
      try {
        harness.dispatch.dispatch({
          taskId: harness.taskId,
          routingDecisionId: decision.id,
          parentInstanceId: harness.rootInstanceId,
          roleId: "explorer",
          roleVersion: harness.roles.get("explorer").version,
          objective: "被篡改的目标",
          objectiveFingerprint: objectiveFingerprint("被篡改的目标"),
          depth: 1,
          taskAllowedTools: TASK_TOOLS,
          parentGrantableTools: TASK_TOOLS,
          allowedTools: ["fs.read", "fs.list"],
          budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
        });
        throw new Error("expected ROUTING_DECISION_INVALID");
      } catch (error) {
        if (!(error instanceof DispatchRejectedError)) throw error;
        expect(error.rejection.code).toBe("ROUTING_DECISION_INVALID");
      }
    } finally {
      harness.close();
    }
  });

  it("rejects cyclic delegation of the same role and objective in the ancestor chain", () => {
    const harness = createService();
    try {
      harness.dispatch.transition(harness.rootInstanceId, "WAITING_CHILD");
      const explorer = authorizedDispatch(harness, {
        roleId: "explorer",
        objective: "重复的调查目标",
        allowedTools: ["fs.read", "fs.list"],
      }).instance;
      harness.dispatch.transition(explorer.id, "RUNNING");
      harness.dispatch.transition(explorer.id, "WAITING_CHILD");
      expectRejection(
        harness,
        {
          parentInstanceId: explorer.id,
          roleId: "explorer",
          objective: "重复的调查目标",
          depth: 2,
          allowedTools: ["fs.read", "fs.list"],
        },
        "OBJECTIVE_CYCLE",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects dispatch when the parent budget cannot fund the child", () => {
    const database = openDatabase({ databasePath: ":memory:" });
    try {
      const tasks = new TaskService(new TaskRepository(database.db));
      const task = tasks.create({
        title: "预算不足",
        objective: "预算不足的任务",
        workspacePath: "/workspace",
        completionContract: {
          objective: "预算不足的任务",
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
        toolRegistry(),
      );
      const root = dispatch.createRootInstance({
        taskId: task.id,
        objective: "预算不足的任务",
        budget: { turns: 1, modelCalls: 1, wallMs: 1_000 },
      });
      dispatch.transition(root.id, "RUNNING");
      const first = dispatch.dispatch({
        taskId: task.id,
        routingDecisionId: dispatch.authorize({
          taskId: task.id,
          parentInstanceId: root.id,
          roleId: "explorer",
          objective: "唯一的预算",
        }).id,
        parentInstanceId: root.id,
        roleId: "explorer",
        roleVersion: roles.get("explorer").version,
        objective: "唯一的预算",
        objectiveFingerprint: objectiveFingerprint("唯一的预算"),
        depth: 1,
        taskAllowedTools: TASK_TOOLS,
        parentGrantableTools: TASK_TOOLS,
        allowedTools: ["fs.read", "fs.list"],
        budget: { turns: 1, modelCalls: 1, wallMs: 1_000 },
      });
      expect(first.grantedBudget.turns).toBe(1);
      const decision = dispatch.authorize({
        taskId: task.id,
        parentInstanceId: root.id,
        roleId: "explorer",
        objective: "没有余额的目标",
      });
      try {
        dispatch.dispatch({
          taskId: task.id,
          routingDecisionId: decision.id,
          parentInstanceId: root.id,
          roleId: "explorer",
          roleVersion: roles.get("explorer").version,
          objective: "没有余额的目标",
          objectiveFingerprint: objectiveFingerprint("没有余额的目标"),
          depth: 1,
          taskAllowedTools: TASK_TOOLS,
          parentGrantableTools: TASK_TOOLS,
          allowedTools: ["fs.read", "fs.list"],
          budget: { turns: 5, modelCalls: 5, wallMs: 5_000 },
        });
        throw new Error("expected BUDGET_INSUFFICIENT");
      } catch (error) {
        if (!(error instanceof DispatchRejectedError)) throw error;
        expect(error.rejection.code).toBe("BUDGET_INSUFFICIENT");
      }
    } finally {
      database.close();
    }
  });

  it("rejects dispatch when the task is no longer active", () => {
    const harness = createService();
    try {
      harness.tasks.transition(harness.taskId, "WAITING_USER");
      expectRejection(
        harness,
        {
          roleId: "explorer",
          objective: "等待用户期间的目标",
          allowedTools: ["fs.read", "fs.list"],
        },
        "TASK_NOT_ACTIVE",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects tools outside the role, task, and parent intersection", () => {
    const harness = createService();
    try {
      expectRejection(
        harness,
        {
          roleId: "explorer",
          objective: "只读调查但请求写工具",
          allowedTools: ["fs.edit"],
        },
        "TOOL_NOT_ALLOWED",
      );
    } finally {
      harness.close();
    }
  });

  it("rejects illegal instance lifecycle transitions", () => {
    const harness = createService();
    try {
      const explorer = authorizedDispatch(harness, {
        roleId: "explorer",
        objective: "生命周期测试",
        allowedTools: ["fs.read", "fs.list"],
      }).instance;
      expect(() => harness.dispatch.transition(explorer.id, "SUCCEEDED")).toThrow(
        "Illegal agent instance transition: CREATED -> SUCCEEDED",
      );
      harness.dispatch.transition(explorer.id, "RUNNING");
      harness.dispatch.transition(explorer.id, "WAITING_CHILD");
      expect(() => harness.dispatch.transition(explorer.id, "SUCCEEDED")).toThrow(
        "Illegal agent instance transition: WAITING_CHILD -> SUCCEEDED",
      );
      harness.dispatch.transition(explorer.id, "RUNNING");
      harness.dispatch.transition(explorer.id, "SUCCEEDED");
    } finally {
      harness.close();
    }
  });

  it("rejects dispatch from a terminal parent instance", () => {
    const harness = createService();
    try {
      const explorer = authorizedDispatch(harness, {
        roleId: "explorer",
        objective: "终态父实例",
        allowedTools: ["fs.read", "fs.list"],
      }).instance;
      harness.dispatch.transition(explorer.id, "RUNNING");
      harness.dispatch.transition(explorer.id, "FAILED");
      expectRejection(
        harness,
        {
          parentInstanceId: explorer.id,
          roleId: "explorer",
          objective: "终态父实例",
          depth: 2,
          allowedTools: ["fs.read", "fs.list"],
        },
        "PARENT_NOT_ACTIVE",
      );
    } finally {
      harness.close();
    }
  });
});
