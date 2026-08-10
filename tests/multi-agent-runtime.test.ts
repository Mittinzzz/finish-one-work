import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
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

function lifecycle(terminal: AgentEvent): readonly AgentEvent[] {
  return [
    { type: "TURN_STARTED", turn: 1 },
    {
      type: "MODEL_FINISHED",
      turn: 1,
      usage: null,
      degradations: [],
    },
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
    payload: {
      summary,
      evidence: [`${summary} evidence`],
      remainingRisks: [],
    },
  };
}

class ScriptedRunner implements ReActRunner {
  public readonly calls: ReActRunInput[] = [];
  readonly #roleCalls = new Map<ReActRunInput["roleId"], number>();

  public async *run(input: ReActRunInput): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    this.calls.push(structuredClone(input));
    const roleCall = this.#roleCalls.get(input.roleId) ?? 0;
    this.#roleCalls.set(input.roleId, roleCall + 1);
    let terminal: AgentEvent;
    if (input.roleId === "orchestrator" && roleCall === 0) {
      terminal = delegation("修改终端界面并提供执行证据", true, ["edit"]);
    } else if (input.roleId === "worker" && roleCall === 0) {
      terminal = delegation("定位终端界面入口和现有样式", false, ["inspect"]);
    } else if (input.roleId === "explorer") {
      terminal = result("已定位交互入口和终端样式文件");
    } else if (input.roleId === "worker") {
      terminal = result("已完成界面修改并运行类型检查");
    } else if (input.roleId === "verifier") {
      terminal = result("独立验证通过");
    } else {
      terminal = result("已汇总 Worker 与 Verifier 的结果");
    }
    for (const event of lifecycle(terminal)) yield event;
  }
}

class ResearchRunner implements ReActRunner {
  public readonly calls: ReActRunInput[] = [];

  public async *run(input: ReActRunInput): AsyncIterable<AgentEvent> {
    await Promise.resolve();
    this.calls.push(structuredClone(input));
    const terminal = input.roleId === "orchestrator" && this.calls.length === 1
      ? delegation(
          "搜索模型价格、推理延迟和 MMLU、HumanEval 等基准测试得分",
          false,
          ["inspect"],
        )
      : input.roleId === "explorer"
        ? result("已通过公开网页搜索收集模型价格和指标")
        : result("已根据联网证据生成调研报告");
    for (const event of lifecycle(terminal)) yield event;
  }
}

function toolRegistry(): ToolRegistry {
  return new ToolRegistry([
    editFileTool,
    listFilesTool,
    readFileTool,
    searchFilesTool,
    gitDiffTool,
    gitStatusTool,
    allowedCommandTool,
    webSearchTool,
    webFetchTool,
  ]);
}

function multiAgentRuntime(runner: ReActRunner): MultiAgentRuntime {
  return new MultiAgentRuntime(runner, new RoleRegistry(), toolRegistry());
}

function runInput(allowWrite = true) {
  return {
    taskId: "task-1",
    objective: "优化终端界面并验证结果",
    workspacePath: "/workspace",
    providerId: "openai-compatible" as const,
    model: "test-model",
    allowedTools: [
      "fs.list",
      "fs.read",
      "fs.search",
      "fs.edit",
      "shell.run",
      "git.status",
      "git.diff",
      "web.search",
      "web.fetch",
    ],
    allowWrite,
    maxTurns: 20,
    maxModelCalls: 20,
    maxWallTimeMinutes: 10,
    messages: [],
  };
}

describe("MultiAgentRuntime", () => {
  it("runs orchestrator, worker, nested explorer, verifier, then returns to orchestrator", async () => {
    const runner = new ScriptedRunner();
    const runtime = multiAgentRuntime(runner);
    const events: MultiAgentEvent[] = [];

    const outcome = await runtime.run(runInput(), (event) => {
      events.push(event);
    });

    expect(outcome.agent.roleId).toBe("orchestrator");
    expect(outcome.finalEvent).toMatchObject({
      type: "RESULT",
      payload: { summary: "已汇总 Worker 与 Verifier 的结果" },
    });
    expect(runner.calls.map((call) => call.roleId)).toEqual([
      "orchestrator",
      "worker",
      "explorer",
      "worker",
      "verifier",
      "orchestrator",
    ]);

    const starts = events.filter((event) => event.type === "AGENT_STARTED");
    expect(starts.map((event) => event.agent.roleId)).toEqual([
      "orchestrator",
      "worker",
      "explorer",
      "verifier",
    ]);
    const worker = starts.find(
      (event) => event.type === "AGENT_STARTED" && event.agent.roleId === "worker",
    );
    const explorer = starts.find(
      (event) => event.type === "AGENT_STARTED" && event.agent.roleId === "explorer",
    );
    const verifier = starts.find(
      (event) => event.type === "AGENT_STARTED" && event.agent.roleId === "verifier",
    );
    if (!worker || !explorer || !verifier) throw new Error("missing agent start event");
    expect(worker.agent.depth).toBe(1);
    expect(explorer.agent.depth).toBe(2);
    expect(explorer.agent.parentInstanceId).toBe(worker.agent.instanceId);
    expect(verifier.agent.depth).toBe(1);
    expect(verifier.agent.parentInstanceId).toBe(outcome.agent.instanceId);

    const workerCall = runner.calls.find((call) => call.roleId === "worker");
    const explorerCall = runner.calls.find((call) => call.roleId === "explorer");
    const verifierCall = runner.calls.find((call) => call.roleId === "verifier");
    expect(workerCall?.allowedTools).toContain("fs.edit");
    expect(explorerCall?.allowedTools).not.toContain("fs.edit");
    expect(explorerCall?.allowedTools).toContain("web.search");
    expect(explorerCall?.allowedTools).toContain("web.fetch");
    expect(verifierCall?.allowedTools).toContain("shell.run");
    expect(verifierCall?.allowedTools).toContain("web.fetch");
    expect(verifierCall?.allowedTools).not.toContain("fs.edit");

    const finalOrchestratorCall = runner.calls.at(-1);
    expect(finalOrchestratorCall?.messages.some((message) =>
      message.content.includes("CHILD_AGENT_RESULT") &&
      message.content.includes("worker"),
    )).toBe(true);
    expect(finalOrchestratorCall?.messages.some((message) =>
      message.content.includes("CHILD_AGENT_RESULT") &&
      message.content.includes("verifier"),
    )).toBe(true);
  });

  it("routes external benchmark research to Explorer instead of treating test scores as an artifact", async () => {
    const runner = new ResearchRunner();
    const runtime = multiAgentRuntime(runner);

    const outcome = await runtime.run({
      ...runInput(false),
      objective: "生成包含价格和基准测试得分的最新模型调研报告",
    });

    expect(outcome.finalEvent).toMatchObject({
      type: "RESULT",
      payload: { summary: "已根据联网证据生成调研报告" },
    });
    expect(runner.calls.map((call) => call.roleId)).toEqual([
      "orchestrator",
      "explorer",
      "orchestrator",
    ]);
    const explorerCall = runner.calls[1];
    expect(explorerCall?.allowedTools).toContain("web.search");
    expect(explorerCall?.allowedTools).toContain("web.fetch");
    expect(explorerCall?.allowedTools).not.toContain("shell.run");
  });

  it("rejects a write child when the turn has no write authorization", async () => {
    const runner = new ScriptedRunner();
    const runtime = multiAgentRuntime(runner);
    const events: MultiAgentEvent[] = [];

    const outcome = await runtime.run(runInput(false), (event) => {
      events.push(event);
    });

    expect(runner.calls.map((call) => call.roleId)).toEqual([
      "orchestrator",
      "orchestrator",
    ]);
    expect(events.some((event) =>
      event.type === "ROUTING_REJECTED" && event.reason.includes("未获得写入授权"),
    )).toBe(true);
    expect(outcome.finalEvent.type).toBe("RESULT");
    const finalCall = runner.calls.at(-1);
    expect(finalCall?.messages.some((message) =>
      message.content.includes("DELEGATION_REJECTED"),
    )).toBe(true);
  });

  it("requests write authorization only after the orchestrator plans a write child", async () => {
    const runner = new ScriptedRunner();
    const runtime = multiAgentRuntime(runner);
    const requests: string[] = [];

    const outcome = await runtime.run({
      ...runInput(false),
      requestWriteAuthorization: ({ objective }) => {
        requests.push(objective);
        return true;
      },
    });

    expect(requests).toEqual(["修改终端界面并提供执行证据"]);
    expect(outcome.finalEvent.type).toBe("RESULT");
    expect(runner.calls[0]?.roleId).toBe("orchestrator");
    expect(runner.calls[0]?.allowedRiskLevels).toEqual(["read", "external"]);
    const workerCall = runner.calls.find((call) => call.roleId === "worker");
    expect(workerCall?.allowedRiskLevels).toEqual(["read", "write", "external"]);
    expect(workerCall?.allowedTools).toContain("fs.edit");
  });
});