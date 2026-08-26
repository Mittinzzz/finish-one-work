import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { DispatchService } from "../src/core/dispatch/dispatch-service.js";
import { CompletionContractSchema } from "../src/core/task/completion-contract.js";
import type { CompletionContract } from "../src/core/task/completion-contract.js";
import { TaskService } from "../src/core/task/task-service.js";
import type { TaskVerificationResult } from "../src/core/verifier/command-verifier.js";
import {
  MultiAgentRuntime,
  type MultiAgentEvent,
  type ReActRunner,
} from "../src/runtime/react/multi-agent-runtime.js";
import type { AgentEvent, ReActRunInput } from "../src/runtime/react/types.js";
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
import { DispatchRepository } from "../src/storage/dispatch-repository.js";
import { openDatabase } from "../src/storage/database.js";
import { TaskRepository } from "../src/storage/task-repository.js";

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

function delegation(
  objective: string,
  requiresWrite: boolean,
  requiredCapabilities: string[],
): AgentEvent {
  return {
    type: "DELEGATION_REQUESTED",
    turn: 1,
    payload: {
      objective,
      requiredCapabilities,
      requiresWrite,
      expectedOutput: ["结构化结果", "可复查证据"],
    },
  };
}

function result(summary: string): AgentEvent {
  return {
    type: "RESULT",
    turn: 1,
    payload: { summary, evidence: [summary], remainingRisks: [] },
  };
}

interface Harness {
  runtime: MultiAgentRuntime;
  dispatch: DispatchService;
  taskId: string;
  close(): void;
}

function createHarness(
  runner: ReActRunner,
  contract: CompletionContract | null,
): Harness {
  const database = openDatabase({ databasePath: ":memory:" });
  const tasks = new TaskService(new TaskRepository(database.db));
  const task = tasks.create({
    title: "M3 验收任务",
    objective: "修复失败测试并验证",
    workspacePath: "/workspace",
    completionContract: contract ?? {
      objective: "修复失败测试并验证",
      successCriteria: [
        {
          id: "criterion-1",
          description: "npm test 退出码为 0",
          verification: { type: "command", command: "npm test" },
        },
      ],
      acceptanceSource: "USER",
    },
  });
  tasks.transition(task.id, "READY");
  tasks.transition(task.id, "RUNNING");
  const roles = new RoleRegistry();
  const tools = toolRegistry();
  const dispatch = new DispatchService(new DispatchRepository(database.db), roles, tools);
  return {
    runtime: new MultiAgentRuntime(runner, roles, tools, dispatch),
    dispatch,
    taskId: task.id,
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
  };
}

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

function verificationFailed(): TaskVerificationResult {
  return {
    passed: false,
    criteria: [
      {
        criterionId: "criterion-1",
        required: true,
        status: "FAILED",
        summary: "npm test 退出码为 0：未通过",
        difference: "期望退出码 0，实际 1",
        details: { exitCode: 1 },
      },
    ],
  };
}

/** Worker 声称完成 → Verifier 通过 → Orchestrator 汇总。 */
class WorkerFlowRunner implements ReActRunner {
  public readonly calls: ReActRunInput[] = [];

  public async *run(input: ReActRunInput): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    const { shouldAbort, ...cloneable } = input;
    void shouldAbort;
    this.calls.push(structuredClone(cloneable));
    let terminal: AgentEvent;
    if (input.roleId === "orchestrator" && this.calls.length === 1) {
      terminal = delegation("修复失败测试", true, ["edit"]);
    } else if (input.roleId === "worker") {
      terminal = result("已修复并自称测试通过");
    } else if (input.roleId === "verifier") {
      terminal = result("独立验证通过");
    } else {
      terminal = result("已汇总结果并宣告完成");
    }
    for (const event of lifecycle(terminal)) yield event;
  }
}

describe("completion contract gate", () => {
  it("does not complete the task when the worker claims success but the command verification fails", async () => {
    const runner = new WorkerFlowRunner();
    const harness = createHarness(runner, null);
    try {
      const events: MultiAgentEvent[] = [];
      const outcome = await harness.runtime.run(
        {
          ...runInput(harness),
          completionContract: CompletionContractSchema.parse({
            objective: "修复失败测试并验证",
            successCriteria: [
              {
                id: "criterion-1",
                description: "npm test 退出码为 0",
                verification: { type: "command", command: "npm test", expectedExitCode: 0 },
              },
            ],
            acceptanceSource: "USER",
          }),
          verifyCriteria: () => Promise.resolve(verificationFailed()),
        },
        (event) => {
          events.push(event);
        },
      );

      expect(outcome.completion?.passed).toBe(false);
      expect(outcome.completion?.criteria[0]?.status).toBe("FAILED");
      const gateRejected = runner.calls.some((call) =>
        call.messages.some((message) =>
          message.content.includes("COMPLETION_GATE_REJECTED"),
        ),
      );
      expect(gateRejected).toBe(true);
      expect(outcome.finalEvent.type).not.toBe("RESULT");

      const criteria = harness.dispatch.latestCriteriaResults(harness.taskId);
      expect(criteria.some((item) => item.criterionId === "criterion-1" && item.status === "FAILED")).toBe(
        true,
      );
      const instances = harness.dispatch.listTaskInstances(harness.taskId);
      const root = instances.find((instance) => instance.parentInstanceId === null);
      expect(root?.status).not.toBe("SUCCEEDED");
    } finally {
      harness.close();
    }
  });

  it("completes the task only when every required criterion passes", async () => {
    const runner = new WorkerFlowRunner();
    const harness = createHarness(runner, null);
    try {
      const outcome = await harness.runtime.run(
        {
          ...runInput(harness),
          completionContract: CompletionContractSchema.parse({
            objective: "修复失败测试并验证",
            successCriteria: [
              {
                id: "criterion-1",
                description: "npm test 退出码为 0",
                verification: { type: "command", command: "npm test", expectedExitCode: 0 },
              },
            ],
            acceptanceSource: "USER",
          }),
          verifyCriteria: () => Promise.resolve(verificationPassed()),
        },
      );

      expect(outcome.finalEvent.type).toBe("RESULT");
      expect(outcome.completion?.passed).toBe(true);
      expect(outcome.completion?.criteria[0]?.status).toBe("PASSED");
      const criteria = harness.dispatch.latestCriteriaResults(harness.taskId);
      expect(criteria.every((item) => item.status === "PASSED")).toBe(true);
      const instances = harness.dispatch.listTaskInstances(harness.taskId);
      expect(instances.map((instance) => instance.roleId)).toEqual([
        "orchestrator",
        "worker",
        "verifier",
      ]);
    } finally {
      harness.close();
    }
  });
});

describe("runtime cancellation propagation", () => {
  it("stops descendants from making further tool calls once the task is cancelled", async () => {
    const runner = new WorkerFlowRunner();
    const harness = createHarness(runner, null);
    try {
      const events: MultiAgentEvent[] = [];
      const outcome = await harness.runtime.run(runInput(harness), (event) => {
        events.push(event);
        if (event.type === "AGENT_STARTED" && event.agent.roleId === "worker") {
          harness.dispatch.cancelTask(harness.taskId);
        }
      });

      expect(runner.calls.map((call) => call.roleId)).toEqual(["orchestrator"]);
      expect(outcome.finalEvent.type).toBe("STOPPED");
      const stoppedEvent = outcome.finalEvent.type === "STOPPED" ? outcome.finalEvent : null;
      expect(stoppedEvent?.reason ?? outcome.summary).toContain("取消");
      const instances = harness.dispatch.listTaskInstances(harness.taskId);
      expect(instances.every((instance) => instance.status === "CANCELLED")).toBe(true);
      expect(
        harness.dispatch.listAudits(harness.taskId).some((a) => a.decision === "TASK_CANCELLED"),
      ).toBe(true);
    } finally {
      harness.close();
    }
  });
});

/** Orchestrator 每轮委派一个新目标，但子结果摘要始终相同（机械循环）。 */
class StalledRunner implements ReActRunner {
  public readonly calls: ReActRunInput[] = [];
  public counter = 0;

  public async *run(input: ReActRunInput): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    const { shouldAbort, ...cloneable } = input;
    void shouldAbort;
    this.calls.push(structuredClone(cloneable));
    let terminal: AgentEvent;
    if (input.roleId === "orchestrator") {
      this.counter += 1;
      terminal = delegation(`调查新的子目标 ${this.counter}`, false, ["inspect"]);
    } else {
      terminal = result("没有任何新发现");
    }
    for (const event of lifecycle(terminal)) yield event;
  }
}

describe("stall recovery routing", () => {
  it("enters recovery after three stalled rounds and escalates to the user when recovery fails", async () => {
    const runner = new StalledRunner();
    const harness = createHarness(runner, null);
    try {
      const events: MultiAgentEvent[] = [];
      const outcome = await harness.runtime.run(runInput(harness), (event) => {
        events.push(event);
      });

      const recovery = events.filter((event) => event.type === "RECOVERY_ENTERED");
      expect(recovery.length).toBeGreaterThanOrEqual(1);

      const orchestratorCalls = runner.calls.filter((call) => call.roleId === "orchestrator");
      expect(orchestratorCalls.some((call) => call.mode === "recovery")).toBe(true);

      expect(outcome.finalEvent.type).toBe("ASK_USER");
      expect(outcome.finalEvent.type === "ASK_USER" ? outcome.finalEvent.question : "").toContain(
        "新进展",
      );

      const root = harness.dispatch
        .listTaskInstances(harness.taskId)
        .find((instance) => instance.parentInstanceId === null);
      expect(root?.status).toBe("WAITING_USER");
    } finally {
      harness.close();
    }
  });
});
