import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DispatchService } from "../src/core/dispatch/dispatch-service.js";
import { CompletionContractSchema } from "../src/core/task/completion-contract.js";
import type { CompletionContract } from "../src/core/task/completion-contract.js";
import { TaskService } from "../src/core/task/task-service.js";
import type { TaskVerificationResult } from "../src/core/verifier/command-verifier.js";
import { FinishError } from "../src/shared/errors.js";
import { openDatabase } from "../src/storage/database.js";
import { DispatchRepository } from "../src/storage/dispatch-repository.js";
import { ResumeRepository } from "../src/storage/resume-repository.js";
import { TaskRepository } from "../src/storage/task-repository.js";
import { SideEffectLedger } from "../src/runtime/react/side-effect-ledger.js";
import { SqliteReActCheckpointStore } from "../src/runtime/react/sqlite-checkpoint-store.js";
import {
  MultiAgentRuntime,
  type MultiAgentEvent,
  type ReActRunner,
} from "../src/runtime/react/multi-agent-runtime.js";
import type { AgentEvent, ReActRunInput } from "../src/runtime/react/types.js";
import type { InternalModelMessage } from "../src/runtime/model/types.js";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { listFilesTool } from "../src/tools/filesystem/list-files-tool.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";
import { searchFilesTool } from "../src/tools/filesystem/search-files-tool.js";
import { gitDiffTool } from "../src/tools/git/git-diff-tool.js";
import { gitStatusTool } from "../src/tools/git/git-status-tool.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { allowedCommandTool } from "../src/tools/shell/allowed-command-tool.js";
import { webFetchTool } from "../src/tools/web/web-fetch-tool.js";
import { webSearchTool } from "../src/tools/web/web-search-tool.js";

const ALLOWED_TOOLS = [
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

function toolRegistry(): ToolRegistry {
  return new ToolRegistry([
    editFileTool,
    listFilesTool,
    readFileTool,
    searchFilesTool,
    allowedCommandTool,
    gitStatusTool,
    gitDiffTool,
    webSearchTool,
    webFetchTool,
  ]);
}

function lifecycle(terminal: AgentEvent): readonly AgentEvent[] {
  return [
    { type: "TURN_STARTED", turn: 1 },
    { type: "MODEL_FINISHED", turn: 1, usage: null, degradations: [] },
    terminal,
  ];
}

function askUser(question: string): AgentEvent {
  return { type: "ASK_USER", turn: 1, question };
}

function result(summary: string): AgentEvent {
  return {
    type: "RESULT",
    turn: 1,
    payload: { summary, evidence: [summary], remainingRisks: [] },
  };
}

function delegation(objective: string, requiresWrite: boolean): AgentEvent {
  return {
    type: "DELEGATION_REQUESTED",
    turn: 1,
    payload: {
      objective,
      requiredCapabilities: requiresWrite ? ["edit"] : ["inspect"],
      requiresWrite,
      expectedOutput: ["结构化结果", "可复查证据"],
    },
  };
}

const CONTRACT: CompletionContract = CompletionContractSchema.parse({
  objective: "修复失败测试并验证",
  successCriteria: [
    {
      id: "criterion-1",
      description: "npm test 退出码为 0",
      verification: { type: "command", command: "npm test", expectedExitCode: 0 },
    },
  ],
  acceptanceSource: "USER",
});

function verificationPassed(): TaskVerificationResult {
  return {
    passed: true,
    criteria: [
      {
        criterionId: "criterion-1",
        required: true,
        status: "PASSED",
        summary: "npm test 退出码为 0：通过",
        difference: null,
        details: { exitCode: 0 },
      },
    ],
  };
}

interface Harness {
  runtime: MultiAgentRuntime;
  dispatch: DispatchService;
  resume: ResumeRepository;
  tasks: TaskService;
  taskId: string;
  close(): void;
}

/**
 * 打开一个“进程”：同一 SQLite 文件可先后打开多个 harness，
 * 后一个 harness 天然模拟进程重启（内存态全部丢失）。
 */
function openProcess(
  databasePath: string,
  taskId: string | null,
  runnerFactory: (store: SqliteReActCheckpointStore) => ReActRunner,
): Harness {
  const database = openDatabase({ databasePath });
  const tasks = new TaskService(new TaskRepository(database.db));
  let id = taskId;
  if (id === null) {
    const task = tasks.create({
      title: "M4 恢复任务",
      objective: "修复失败测试并验证",
      workspacePath: "/workspace",
      completionContract: CONTRACT,
    });
    tasks.transition(task.id, "READY");
    tasks.transition(task.id, "RUNNING");
    id = task.id;
  }
  const roles = new RoleRegistry();
  const tools = toolRegistry();
  const repo = new DispatchRepository(database.db);
  const dispatch = new DispatchService(repo, roles, tools);
  const resume = new ResumeRepository(database.db);
  const sideEffects = new SideEffectLedger(resume);
  const store = new SqliteReActCheckpointStore(resume);
  const runner = runnerFactory(store);
  const runtime = new MultiAgentRuntime(runner, roles, tools, dispatch, resume, sideEffects);
  return {
    runtime,
    dispatch,
    resume,
    tasks,
    taskId: id,
    close: () => database.close(),
  };
}

function runInput(harness: Harness) {
  return {
    taskId: harness.taskId,
    objective: "修复失败测试并验证",
    workspacePath: "/workspace",
    providerId: "openai-compatible" as const,
    model: "test-model",
    allowedTools: [...ALLOWED_TOOLS],
    allowWrite: true,
    maxTurns: 30,
    maxModelCalls: 30,
    maxWallTimeMinutes: 10,
    messages: [],
    completionContract: CONTRACT,
    verifyCriteria: () => Promise.resolve(verificationPassed()),
  };
}

/**
 * 模拟真实 ReActRuntime 的 FakeRunner：
 * 1. 每次 run 结束把 [system, ...input.messages, assistant 决策] 保存进持久化 checkpoint；
 * 2. checkpoint() 从持久化存储读取，跨进程可用。
 */
class CheckpointingFakeRunner implements ReActRunner {
  public readonly calls: ReActRunInput[] = [];

  public constructor(
    private readonly store: SqliteReActCheckpointStore,
    private readonly script: (
      call: ReActRunInput,
      callIndex: number,
    ) => AgentEvent | Error,
  ) {}

  public async *run(input: ReActRunInput): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    const { shouldAbort, executedEffectKeys, ...cloneable } = input;
    void shouldAbort;
    void executedEffectKeys;
    this.calls.push(structuredClone(cloneable));
    const terminalOrError = this.script(input, this.calls.length);
    if (terminalOrError instanceof Error) {
      // 模拟进程崩溃：不做任何持久化清理，异常向上抛出。
      throw terminalOrError;
    }
    for (const event of lifecycle(terminalOrError)) yield event;
    await this.store.save({
      taskId: input.taskId,
      instanceId: input.instanceId,
      roleId: input.roleId,
      turn: 1,
      modelCalls: 1,
      toolCalls: 0,
      messages: [
        { role: "system", content: `role:${input.roleId}`, toolCalls: [] },
        ...input.messages,
        {
          role: "assistant",
          content: JSON.stringify({ terminal: terminalOrError.type }),
          toolCalls: [],
        },
      ],
      updatedAt: new Date().toISOString(),
    });
  }

  public checkpoint(instanceId: string): { messages: readonly InternalModelMessage[] } | null {
    const cp = this.store.get(instanceId);
    return cp ? { messages: cp.messages } : null;
  }
}

async function freshDatabase(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "finish-m4-resume-"));
  return join(dir, "finish.db");
}

describe("M4 resume: waiting for user survives process restart", () => {
  it("resumes after exit while WAITING_USER: answer injected, budget and history preserved", async () => {
    const databasePath = await freshDatabase();

    // 进程 1：orchestrator 询问用户后安全停止。
    const phase1 = openProcess(databasePath, null, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return askUser("请选择修复方案 A 还是 B？");
        return result("子结果");
      }),
    );
    try {
      const outcome = await phase1.runtime.run(runInput(phase1));
      expect(outcome.finalEvent.type).toBe("ASK_USER");

      const root = phase1.dispatch.rootInstance(phase1.taskId);
      expect(root?.status).toBe("WAITING_USER");
      const request = phase1.resume.latestOpenUserRequest(phase1.taskId);
      expect(request?.question).toContain("修复方案");
      // 安全停止：Run 会话已正常关闭。
      expect(phase1.resume.openRunSessions(phase1.taskId)).toHaveLength(0);
      // 恢复点已持久化。
      expect(phase1.resume.getRunCheckpoint(phase1.taskId)?.rootInstanceId).toBe(root?.id);
      const usagePhase1 = phase1.dispatch.taskUsage(phase1.taskId);
      expect(usagePhase1.turns).toBeGreaterThan(0);
    } finally {
      phase1.close(); // “进程退出”
    }

    // 进程 2：模拟重启后带回答恢复。
    const phase2 = openProcess(databasePath, phase1.taskId, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return result("已按用户方案完成修复");
        return result("子结果");
      }),
    );
    try {
      const outcome = await phase2.runtime.resume({
        ...runInput(phase2),
        userAnswer: "用方案 A",
      });
      expect(outcome.finalEvent.type).toBe("RESULT");
      expect(outcome.completion?.passed).toBe(true);

      // 用户请求已被回答并关闭。
      const request = phase2.resume.latestOpenUserRequest(phase2.taskId);
      expect(request).toBeNull();
      const answered = phase2.resume.listUserRequests(phase2.taskId).at(0);
      expect(answered).toBeDefined();
      expect(answered?.status).toBe("ANSWERED");
      expect(answered?.answer).toBe("用方案 A");

      // 恢复后的消息历史包含第一段的决策与注入的回答（尝试历史正确）。
      const orchestratorCall = (
        phase2.runtime as unknown as { react: CheckpointingFakeRunner }
      ).react.calls.find((call) => call.roleId === "orchestrator");
      expect(orchestratorCall).toBeDefined();
      const history = orchestratorCall?.messages ?? [];
      const historyText = JSON.stringify(history);
      expect(historyText).toContain("ASK_USER"); // 第一段决策消息恢复
      expect(historyText).toContain("用方案 A"); // 用户回答注入
      expect(historyText).toContain("USER_ANSWER");

      // 恢复后的预算正确：跨进程累计而非重置。
      const usagePhase2 = phase2.dispatch.taskUsage(phase2.taskId);
      expect(usagePhase2.turns).toBeGreaterThan(1);
      expect(usagePhase2.turns).toBeGreaterThanOrEqual(
        phase1 ? 2 : 0,
      );

      const root = phase2.dispatch.rootInstance(phase2.taskId);
      expect(root?.status).toBe("SUCCEEDED");
    } finally {
      phase2.close();
    }
  });
});

describe("M4 crash recovery", () => {
  it("recovers orphan instances and open run sessions after a crash", async () => {
    const databasePath = await freshDatabase();

    // 进程 1：委派 worker 后“进程崩溃”（异常退出，无任何清理）。
    const phase1 = openProcess(databasePath, null, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return delegation("修复失败测试", true);
        if (call.roleId === "worker") {
          return new Error("Simulated crash: process killed while worker running");
        }
        return result("子结果");
      }),
    );
    const crashedTaskId = phase1.taskId;
    try {
      await expect(phase1.runtime.run(runInput(phase1))).rejects.toThrow("Simulated crash");
      // 崩溃现场：Run 会话未关闭，root 等待子实例，worker 停在 RUNNING。
      expect(phase1.resume.openRunSessions(crashedTaskId)).toHaveLength(1);
      const instances = phase1.dispatch.listTaskInstances(crashedTaskId);
      const root = instances.find((instance) => instance.parentInstanceId === null);
      const worker = instances.find((instance) => instance.roleId === "worker");
      expect(root?.status).toBe("WAITING_CHILD");
      expect(worker?.status).toBe("RUNNING");
    } finally {
      phase1.close(); // “进程退出”
    }

    // 进程 2：resume 触发崩溃恢复。
    const phase2 = openProcess(databasePath, crashedTaskId, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return result("崩溃后已重新汇总并完成");
        return result("子结果");
      }),
    );
    try {
      const events: MultiAgentEvent[] = [];
      const outcome = await phase2.runtime.resume(runInput(phase2), (event) => {
        events.push(event);
      });
      expect(outcome.finalEvent.type).toBe("RESULT");

      // 孤儿 worker 已结算并标记 BLOCKED。
      const instances = phase2.dispatch.listTaskInstances(phase2.taskId);
      const worker = instances.find((instance) => instance.roleId === "worker");
      expect(worker?.status).toBe("BLOCKED");
      expect(worker?.finishedAt).not.toBeNull();

      // 崩溃会话已标记恢复。
      const sessions = phase2.resume.listRunSessions(phase2.taskId);
      expect(sessions.some((session) => session.endReason === "CRASH_RECOVERED")).toBe(true);
      expect(phase2.resume.openRunSessions(phase2.taskId)).toHaveLength(0);

      // 根实例恢复执行并成功。
      const root = instances.find((instance) => instance.parentInstanceId === null);
      expect(root?.status).toBe("SUCCEEDED");

      // 恢复动作留有审计痕迹。
      const audits = phase2.dispatch.listAudits(phase2.taskId);
      expect(
        audits.some((audit) => audit.decision === "LEDGER_RESTORED"),
      ).toBe(true);
    } finally {
      phase2.close();
    }
  });
});

describe("M4 cancel semantics after persistence", () => {
  it("refuses to resume a task whose root instance was cancelled", async () => {
    const databasePath = await freshDatabase();
    const phase1 = openProcess(databasePath, null, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return askUser("需要用户补充信息");
        return result("子结果");
      }),
    );
    try {
      const outcome = await phase1.runtime.run(runInput(phase1));
      expect(outcome.finalEvent.type).toBe("ASK_USER");
      phase1.dispatch.cancelTask(phase1.taskId);
    } finally {
      phase1.close();
    }

    const phase2 = openProcess(databasePath, phase1.taskId, (store) =>
      new CheckpointingFakeRunner(store, () => result("不应执行")),
    );
    try {
      await expect(phase2.runtime.resume(runInput(phase2))).rejects.toBeInstanceOf(FinishError);
    } finally {
      phase2.close();
    }
  });

  it("stops safely when the task is paused mid-run and can resume afterwards", async () => {
    const databasePath = await freshDatabase();
    const phase1 = openProcess(databasePath, null, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return askUser("先暂停一下：请确认预算");
        return result("子结果");
      }),
    );
    try {
      const outcome = await phase1.runtime.run(runInput(phase1));
      expect(outcome.finalEvent.type).toBe("ASK_USER");
      // 用户跨进程置为 PAUSED。
      phase1.tasks.transition(phase1.taskId, "PAUSED");
    } finally {
      phase1.close();
    }

    const phase2 = openProcess(databasePath, phase1.taskId, (store) =>
      new CheckpointingFakeRunner(store, (call) => {
        if (call.roleId === "orchestrator") return askUser("再次询问");
        return result("子结果");
      }),
    );
    try {
      // Task 仍处于 PAUSED：resume 后运行循环立即检测并安全停止。
      const outcome = await phase2.runtime.resume(runInput(phase2));
      expect(outcome.finalEvent.type).toBe("STOPPED");
      if (outcome.finalEvent.type === "STOPPED") {
        expect(outcome.finalEvent.reason).toContain("paused");
      }
      const root = phase2.dispatch.rootInstance(phase2.taskId);
      expect(root?.status).toBe("WAITING_USER");
    } finally {
      phase2.close();
    }
  });
});
