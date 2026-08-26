import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DispatchService } from "../src/core/dispatch/dispatch-service.js";
import { TaskService } from "../src/core/task/task-service.js";
import { openDatabase } from "../src/storage/database.js";
import { DispatchRepository } from "../src/storage/dispatch-repository.js";
import { ResumeRepository } from "../src/storage/resume-repository.js";
import { TaskRepository } from "../src/storage/task-repository.js";
import { SideEffectLedger } from "../src/runtime/react/side-effect-ledger.js";
import { SqliteReActCheckpointStore } from "../src/runtime/react/sqlite-checkpoint-store.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";

async function databasePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "finish-m4-persist-"));
  return join(dir, "finish.db");
}

function tools(): ToolRegistry {
  return new ToolRegistry([editFileTool, readFileTool]);
}

describe("M4 persistence", () => {
  it("keeps react checkpoints across store instances (process restart)", async () => {
    const path = await databasePath();
    const first = openDatabase({ databasePath: path });
    const repo = new ResumeRepository(first.db);
    const store = new SqliteReActCheckpointStore(repo);
    await store.save({
      taskId: "task-1",
      instanceId: "agent-1",
      roleId: "orchestrator",
      turn: 3,
      modelCalls: 4,
      toolCalls: 2,
      messages: [
        { role: "user", content: "objective", toolCalls: [] },
        { role: "assistant", content: "decision", toolCalls: [] },
      ],
      updatedAt: new Date().toISOString(),
    });
    first.close();

    const second = openDatabase({ databasePath: path });
    const restored = new SqliteReActCheckpointStore(new ResumeRepository(second.db));
    const checkpoint = restored.get("agent-1");
    expect(checkpoint).not.toBeNull();
    expect(checkpoint?.turn).toBe(3);
    expect(checkpoint?.modelCalls).toBe(4);
    expect(checkpoint?.messages).toHaveLength(2);
    expect(checkpoint?.messages[0]?.content).toBe("objective");
    second.close();
  });

  it("records high-risk side effects with idempotency keys and deduplicates replays", async () => {
    const path = await databasePath();
    const database = openDatabase({ databasePath: path });
    try {
      const ledger = new SideEffectLedger(new ResumeRepository(database.db));
      const input = { path: "src/a.ts", oldText: "a", newText: "b" };
      const first = ledger.record({
        taskId: "task-1",
        instanceId: "agent-1",
        toolName: "fs.edit",
        toolInput: input,
        riskLevel: "write",
        summary: "edit src/a.ts",
      });
      expect(first).toBe(true);
      // 相同工具 + 相同输入：幂等键命中，不重复入账。
      const replay = ledger.record({
        taskId: "task-1",
        instanceId: "agent-1",
        toolName: "fs.edit",
        toolInput: { ...input },
        riskLevel: "write",
        summary: "edit src/a.ts again",
      });
      expect(replay).toBe(false);
      // 不同输入：新键。
      const different = ledger.record({
        taskId: "task-1",
        instanceId: "agent-1",
        toolName: "fs.edit",
        toolInput: { path: "src/b.ts", oldText: "a", newText: "b" },
        riskLevel: "write",
        summary: "edit src/b.ts",
      });
      expect(different).toBe(true);
      // read 工具不记入副作用账本。
      const read = ledger.record({
        taskId: "task-1",
        instanceId: "agent-1",
        toolName: "fs.read",
        toolInput: { path: "src/a.ts" },
        riskLevel: "read",
        summary: "read src/a.ts",
      });
      expect(read).toBe(false);

      const keys = ledger.executedKeys("task-1", "agent-1");
      expect(keys).toHaveLength(2);
      const effects = ledger.listTaskEffects("task-1");
      expect(effects.map((item) => item.toolName).sort()).toEqual(["fs.edit", "fs.edit"]);
    } finally {
      database.close();
    }
  });

  it("manages user requests: open, answer and reopen detection", async () => {
    const path = await databasePath();
    const database = openDatabase({ databasePath: path });
    try {
      const repo = new ResumeRepository(database.db);
      const request = repo.openUserRequest({
        taskId: "task-1",
        instanceId: "agent-root",
        requestType: "CHOICE",
        question: "选择方案 A 还是 B？",
        options: ["A", "B"],
        defaultSuggestion: "A",
      });
      expect(repo.latestOpenUserRequest("task-1")?.id).toBe(request.id);
      const answered = repo.answerUserRequest(request.id, "选 A");
      expect(answered.status).toBe("ANSWERED");
      expect(answered.answer).toBe("选 A");
      expect(repo.latestOpenUserRequest("task-1")).toBeNull();
      expect(repo.listUserRequests("task-1")).toHaveLength(1);
    } finally {
      database.close();
    }
  });

  it("tracks run sessions for crash detection", async () => {
    const path = await databasePath();
    const database = openDatabase({ databasePath: path });
    try {
      const repo = new ResumeRepository(database.db);
      const session = repo.startRunSession({ taskId: "task-1", rootInstanceId: "agent-root" });
      expect(repo.openRunSessions("task-1")).toHaveLength(1);
      repo.finishRunSession(session.id, "FINAL:RESULT");
      expect(repo.openRunSessions("task-1")).toHaveLength(0);
      expect(repo.listRunSessions("task-1")[0]?.endReason).toBe("FINAL:RESULT");
      // 崩溃：新会话未关闭即进程退出。
      const crashed = repo.startRunSession({ taskId: "task-1", rootInstanceId: "agent-root" });
      expect(repo.openRunSessions("task-1")).toHaveLength(1);
      repo.finishRunSession(crashed.id, "CRASH_RECOVERED");
      expect(repo.openRunSessions("task-1")).toHaveLength(0);
    } finally {
      database.close();
    }
  });

  it("restores budget ledger conservatively: settled children no longer occupy parent quota", async () => {
    const path = await databasePath();
    const database = openDatabase({ databasePath: path });
    try {
      const roles = new RoleRegistry();
      const registry = tools();
      const repo = new DispatchRepository(database.db);
      const tasks = new TaskService(new TaskRepository(database.db));
      const task = tasks.create({
        title: "M4 预算恢复",
        objective: "root objective",
        workspacePath: "/workspace",
        completionContract: {
          objective: "root objective",
          successCriteria: [
            {
              id: "criterion-1",
              description: "示例标准",
              verification: { type: "command", command: "true" },
            },
          ],
          constraints: [],
          acceptanceSource: "USER",
        },
      });
      tasks.transition(task.id, "READY");
      tasks.transition(task.id, "RUNNING");
      const dispatch = new DispatchService(repo, roles, registry, {
        taskMaxConcurrentInstances: 3,
      });
      const taskId = task.id;

      // root: reserved 10 turns
      const root = dispatch.createRootInstance({
        taskId,
        objective: "root objective",
        budget: { turns: 10, modelCalls: 10, wallMs: 100_000 },
      });
      dispatch.transition(root.id, "RUNNING");
      dispatch.consume(root.id, { turns: 1, modelCalls: 1, wallMs: 1_000 });

      // childA: 活动，占用 5
      const decisionA = dispatch.authorize({
        taskId,
        parentInstanceId: root.id,
        roleId: "explorer",
        objective: "child a",
      });
      const childA = dispatch.dispatch({
        taskId,
        routingDecisionId: decisionA.id,
        parentInstanceId: root.id,
        roleId: "explorer",
        roleVersion: roles.get("explorer").version,
        objective: "child a",
        objectiveFingerprint: decisionA.objectiveFingerprint,
        depth: 1,
        taskAllowedTools: ["fs.read"],
        parentGrantableTools: ["fs.read"],
        allowedTools: ["fs.read"],
        budget: { turns: 5, modelCalls: 5, wallMs: 50_000 },
      });
      dispatch.transition(childA.instance.id, "RUNNING");

      // childB: 已结算——消耗 3、返还 2
      const decisionB = dispatch.authorize({
        taskId,
        parentInstanceId: root.id,
        roleId: "verifier",
        objective: "child b",
      });
      const childB = dispatch.dispatch({
        taskId,
        routingDecisionId: decisionB.id,
        parentInstanceId: root.id,
        roleId: "verifier",
        roleVersion: roles.get("verifier").version,
        objective: "child b",
        objectiveFingerprint: decisionB.objectiveFingerprint,
        depth: 1,
        taskAllowedTools: ["fs.read"],
        parentGrantableTools: ["fs.read"],
        allowedTools: ["fs.read"],
        budget: { turns: 3, modelCalls: 3, wallMs: 30_000 },
      });
      dispatch.transition(childB.instance.id, "RUNNING");
      dispatch.consume(childB.instance.id, { turns: 3, modelCalls: 3, wallMs: 30_000 });
      dispatch.transition(childB.instance.id, "SUCCEEDED");
      dispatch.settle(childB.instance.id, {
        finalType: "RESULT",
        summary: "done",
        evidence: [],
        remainingRisks: [],
        budgetUsed: { turns: 3, modelCalls: 3, wallMs: 30_000 },
      });

      // root.used = 1 + 3 = 4（childB 冒泡）。
      expect(dispatch.taskUsage(taskId).turns).toBe(4);

      // “重启进程”：新 DispatchService 从持久化行重建账本。
      const restoredDispatch = new DispatchService(repo, roles, registry, {
        taskMaxConcurrentInstances: 3,
      });
      const restoredRoot = restoredDispatch.restoreTask(taskId);
      expect(restoredRoot?.id).toBe(root.id);
      expect(restoredDispatch.taskUsage(taskId).turns).toBe(4);

      // 守恒验证：恢复后派发 childC 请求 4 turns。
      // - 活动的 childA 仍占用 5（正确 attach）；
      // - 已结算的 childB 不再占用（reserved 已削减、不 attach）；
      // 因此 available = 10 - 4 - 5 = 1，granted 只剩 1。
      // 若终态子实例被错误 attach，available = 10 - 4 - 5 - 3 < 0 会直接拒绝派发。
      const decisionC = dispatch.authorize({
        taskId,
        parentInstanceId: root.id,
        roleId: "verifier",
        objective: "child c",
      });
      const childC = restoredDispatch.dispatch({
        taskId,
        routingDecisionId: decisionC.id,
        parentInstanceId: root.id,
        roleId: "verifier",
        roleVersion: roles.get("verifier").version,
        objective: "child c",
        objectiveFingerprint: decisionC.objectiveFingerprint,
        depth: 1,
        taskAllowedTools: ["fs.read"],
        parentGrantableTools: ["fs.read"],
        allowedTools: ["fs.read"],
        budget: { turns: 4, modelCalls: 4, wallMs: 40_000 },
      });
      expect(childC.grantedBudget.turns).toBe(1);

      // 守恒验证二：恢复后继续消耗，冒泡逻辑仍正确。
      restoredDispatch.consume(root.id, { turns: 1, modelCalls: 1, wallMs: 1_000 });
      expect(restoredDispatch.taskUsage(taskId).turns).toBe(5);
    } finally {
      database.close();
    }
  });
});
