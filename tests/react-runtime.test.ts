import { access, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { ToolPermissionPolicy } from "../src/policy/tool-permission-policy.js";
import { ModelInvoker } from "../src/runtime/model/model-invoker.js";
import { ModelProviderRegistry } from "../src/runtime/model/provider-registry.js";
import type {
  InternalModelEvent,
  InternalModelRequest,
  ModelCapabilities,
  ModelProvider,
} from "../src/runtime/model/types.js";
import { FileArtifactStore } from "../src/runtime/react/artifact-store.js";
import { InMemoryReActCheckpointStore } from "../src/runtime/react/checkpoint-store.js";
import { StructuredDecisionEngine } from "../src/runtime/react/decision-engine.js";
import { ReActRuntime } from "../src/runtime/react/react-runtime.js";
import type { AgentEvent, ReActRunInput } from "../src/runtime/react/types.js";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { allowedCommandTool } from "../src/tools/shell/allowed-command-tool.js";
import { testCommandTool } from "../src/tools/shell/test-command-tool.js";

class ScriptedProvider implements ModelProvider {
  public readonly id = "openai-compatible" as const;
  public readonly requests: InternalModelRequest[] = [];
  public calls = 0;

  public constructor(
    private readonly scripts: readonly (readonly InternalModelEvent[] | Error)[],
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

  public async *stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent> {
    await Promise.resolve();
    this.requests.push(structuredClone(request));
    const script = this.scripts[this.calls] ?? this.scripts.at(-1) ?? [];
    this.calls += 1;
    if (script instanceof Error) throw script;
    for (const event of script) yield event;
  }
}

function done(): InternalModelEvent {
  return { type: "DONE", finishReason: "stop", providerMetadata: {} };
}

function resultDecision(summary = "local result"): string {
  return JSON.stringify({
    decision: "RETURN_RESULT",
    reason: "局部目标已完成",
    expectedProgress: "提供可复查结果",
    payload: { summary, evidence: ["tool evidence"], remainingRisks: [] },
    fallback: "若验证失败则返回父 Orchestrator",
  });
}

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "finish-react-"));
}

function setup(provider: ScriptedProvider, root: string, tools: ToolRegistry) {
  const roles = new RoleRegistry();
  const checkpoints = new InMemoryReActCheckpointStore();
  const runtime = new ReActRuntime(
    new StructuredDecisionEngine(
      new ModelInvoker(new ModelProviderRegistry([provider])),
    ),
    tools,
    roles,
    new ToolPermissionPolicy(roles, tools),
    checkpoints,
    new FileArtifactStore(join(root, ".finish")),
  );
  return { runtime, checkpoints };
}

async function collect(runtime: ReActRuntime, input: ReActRunInput): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of runtime.run(input)) events.push(event);
  return events;
}

function input(
  root: string,
  overrides: Partial<ReActRunInput> = {},
): ReActRunInput {
  return {
    taskId: "task-1",
    instanceId: "instance-1",
    iterationId: "iteration-1",
    roleId: "explorer",
    objective: "完成局部目标",
    workspacePath: root,
    providerId: "openai-compatible",
    model: "test-model",
    allowedTools: [],
    allowedRiskLevels: ["read"],
    maxTurns: 5,
    maxToolCalls: 5,
    maxModelCalls: 5,
    messages: [],
    ...overrides,
  };
}

describe("ReActRuntime", () => {
  it("runs a Worker tool loop that fixes a predefined failing test", async () => {
    const root = await workspace();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ scripts: { test: "node test.js" } }),
      "utf8",
    );
    await writeFile(
      join(root, "test.js"),
      "const fs=require('fs');process.exit(fs.existsSync('result.txt')&&fs.readFileSync('result.txt','utf8')==='done'?0:1);",
      "utf8",
    );
    const provider = new ScriptedProvider([
      [
        { type: "REASONING_DELTA", text: "先创建修复文件" },
        {
          type: "TOOL_CALL",
          callId: "call-1",
          name: "fs.edit",
          arguments: JSON.stringify({ path: "result.txt", content: "done" }),
        },
        done(),
      ],
      [
        {
          type: "TOOL_CALL",
          callId: "call-2",
          name: "shell.run",
          arguments: JSON.stringify({ executable: "npm", args: ["test"], cwd: "." }),
        },
        done(),
      ],
      [{ type: "TEXT_DELTA", text: resultDecision("测试已修复") }, done()],
    ]);
    const tools = new ToolRegistry([editFileTool, allowedCommandTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        roleId: "worker",
        allowedTools: ["fs.edit", "shell.run"],
        allowedRiskLevels: ["read", "write"],
      }),
    );

    await expect(readFile(join(root, "result.txt"), "utf8")).resolves.toBe("done");
    expect(events.filter((event) => event.type === "TOOL_FINISHED")).toHaveLength(2);
    expect(events).toContainEqual({
      type: "RESULT",
      turn: 3,
      payload: {
        summary: "测试已修复",
        evidence: ["tool evidence"],
        remainingRisks: [],
      },
    });
    expect(provider.requests[1]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          reasoningContent: "先创建修复文件",
          toolCalls: [expect.objectContaining({ callId: "call-1" })],
        }),
        expect.objectContaining({ role: "tool", toolCallId: "call-1" }),
      ]),
    );
    expect(checkpoints.get("instance-1")).toMatchObject({
      turn: 3,
      modelCalls: 3,
      toolCalls: 2,
    });
  });

  it("runs Explorer with read-only tools and stores large output as an Artifact", async () => {
    const root = await workspace();
    await writeFile(join(root, "large.txt"), "x".repeat(10_000), "utf8");
    const provider = new ScriptedProvider([
      [
        {
          type: "TOOL_CALL",
          callId: "call-read",
          name: "fs.read",
          arguments: JSON.stringify({ path: "large.txt", limit: 16_384 }),
        },
        done(),
      ],
      [{ type: "TEXT_DELTA", text: resultDecision("调查完成") }, done()],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, { allowedTools: ["fs.read"], allowedRiskLevels: ["read"] }),
    );

    const toolEvent = events.find((event) => event.type === "TOOL_FINISHED");
    expect(toolEvent).toMatchObject({ type: "TOOL_FINISHED", toolName: "fs.read", ok: true });
    if (!toolEvent || toolEvent.type !== "TOOL_FINISHED") throw new Error("missing tool event");
    expect(toolEvent.artifactId).not.toBeNull();
    expect(toolEvent.observation.length).toBeLessThan(5_000);
    expect(toolEvent.observation).toContain("Artifact");
    const checkpoint = checkpoints.get("instance-1");
    expect(
      checkpoint?.messages.some((message) =>
        message.content.includes(toolEvent.artifactId ?? "missing-artifact"),
      ),
    ).toBe(true);
    const artifactDirectory = join(root, ".finish", "artifacts", "task-1");
    await expect(access(artifactDirectory)).resolves.toBeUndefined();
  });

  it("places conversation history before the current local objective", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [{ type: "TEXT_DELTA", text: resultDecision("连续回答") }, done()],
    ]);
    const tools = new ToolRegistry([]);
    const { runtime } = setup(provider, root, tools);

    await collect(
      runtime,
      input(root, {
        objective: "当前问题",
        messages: [
          { role: "user", content: "上一个问题", toolCalls: [] },
          { role: "assistant", content: "上一个回答", toolCalls: [] },
        ],
      }),
    );

    const messages = provider.requests[0]?.messages ?? [];
    expect(messages.map((message) => message.role)).toEqual([
      "system",
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(messages[1]?.content).toContain("STRUCTURED_OUTPUT_FALLBACK");
    expect(messages.at(-1)?.content).toContain('"localObjective":"当前问题"');
  });

  it("blocks and records an ungranted shell command requested by the model", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [
        {
          type: "TEXT_DELTA",
          text: JSON.stringify({
            decision: "CALL_TOOL",
            reason: "尝试运行测试",
            expectedProgress: "获取测试结果",
            payload: {
              name: "shell.run",
              input: { executable: "npm", args: ["test"], cwd: "." },
            },
            fallback: "停止",
          }),
        },
        done(),
      ],
    ]);
    const tools = new ToolRegistry([readFileTool, allowedCommandTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        roleId: "worker",
        allowedTools: ["fs.read"],
        allowedRiskLevels: ["read"],
      }),
    );

    expect(events).toContainEqual({
      type: "TOOL_REJECTED",
      turn: 1,
      toolName: "shell.run",
      reason: "shell.run was not granted to this agent instance",
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "STOPPED", turn: 1, status: "BLOCKED" }),
    );
    expect(checkpoints.get("instance-1")).toMatchObject({ modelCalls: 1, toolCalls: 0 });
  });

  it("rejects a deterministic-only tool before making a model request", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([[{ type: "TEXT_DELTA", text: resultDecision() }, done()]]);
    const tools = new ToolRegistry([testCommandTool]);
    const { runtime } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        roleId: "verifier",
        allowedTools: ["shell.test"],
        allowedRiskLevels: ["read", "write"],
      }),
    );

    expect(events).toContainEqual({
      type: "TOOL_REJECTED",
      turn: 0,
      toolName: "shell.test",
      reason: "shell.test is reserved for deterministic system use",
    });
    expect(provider.calls).toBe(0);
  });

  it("returns tool Schema errors as observations and lets the next Turn recover", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [
        {
          type: "TOOL_CALL",
          callId: "call-bad",
          name: "fs.read",
          arguments: JSON.stringify({ path: "" }),
        },
        done(),
      ],
      [{ type: "TEXT_DELTA", text: resultDecision("已根据工具错误停止重试") }, done()],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(runtime, input(root, { allowedTools: ["fs.read"] }));

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "TOOL_FINISHED",
        turn: 1,
        toolName: "fs.read",
        ok: false,
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: "RESULT", turn: 2 }));
    expect(checkpoints.get("instance-1")).toMatchObject({ modelCalls: 2, toolCalls: 1 });
  });

  it("maps provider-safe names in text decisions back to internal tool names", async () => {
    const root = await workspace();
    await writeFile(join(root, "target.txt"), "mapped", "utf8");
    const provider = new ScriptedProvider([
      [
        {
          type: "TEXT_DELTA",
          text: JSON.stringify({
            decision: "CALL_TOOL",
            reason: "读取目标文件",
            expectedProgress: "获取文件内容",
            payload: { name: "fs__read", input: { path: "target.txt" } },
            fallback: "读取失败则返回错误",
          }),
        },
        done(),
      ],
      [{ type: "TEXT_DELTA", text: resultDecision("映射成功") }, done()],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, { allowedTools: ["fs.read"] }),
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "TOOL_FINISHED",
        toolName: "fs.read",
        ok: true,
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "RESULT", turn: 2 }),
    );
  });

  it("repairs an invalid TurnDecision once and accounts for both model calls", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [{ type: "TEXT_DELTA", text: "not-json" }, done()],
      [{ type: "TEXT_DELTA", text: resultDecision("repaired") }, done()],
    ]);
    const tools = new ToolRegistry([]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(runtime, input(root, { maxModelCalls: 2 }));

    expect(events).toContainEqual(
      expect.objectContaining({ type: "DECISION", turn: 1, repaired: true }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "RESULT", turn: 1 }),
    );
    expect(provider.calls).toBe(2);
    expect(checkpoints.get("instance-1")).toMatchObject({ modelCalls: 2, turn: 1 });
  });

  it("does not replay invalid native tool calls without matching tool results", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [
        {
          type: "TOOL_CALL",
          callId: "call-a",
          name: "fs.read",
          arguments: JSON.stringify({ path: "a.txt" }),
        },
        {
          type: "TOOL_CALL",
          callId: "call-b",
          name: "fs.read",
          arguments: JSON.stringify({ path: "b.txt" }),
        },
        done(),
      ],
      [{ type: "TEXT_DELTA", text: resultDecision("已修复并继续") }, done()],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, { allowedTools: ["fs.read"], maxModelCalls: 2 }),
    );

    expect(events).toContainEqual(
      expect.objectContaining({ type: "DECISION", turn: 1, repaired: true }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "RESULT", turn: 1 }),
    );
    const repairRequest = provider.requests[1];
    expect(repairRequest).toBeDefined();
    const failedResponse = repairRequest?.messages.find((message) =>
      message.content.includes("invalidToolCalls"),
    );
    expect(failedResponse).toMatchObject({ role: "assistant", toolCalls: [] });
    expect(repairRequest?.messages.every((message) => message.toolCalls.length === 0)).toBe(true);
  });

  it("stops on a truncated model stream without a DONE event", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [{ type: "TEXT_DELTA", text: resultDecision("must not be accepted") }],
    ]);
    const tools = new ToolRegistry([]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(runtime, input(root));

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "STOPPED",
        turn: 1,
        status: "BLOCKED",
        reason: "model stream ended without a DONE event",
      }),
    );
    expect(events.some((event) => event.type === "RESULT")).toBe(false);
    expect(checkpoints.get("instance-1")).toMatchObject({ modelCalls: 1, toolCalls: 0 });
  });

  it("stops safely after one failed repair without changing tools or state", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [{ type: "TEXT_DELTA", text: "invalid-1" }, done()],
      [{ type: "TEXT_DELTA", text: "invalid-2" }, done()],
    ]);
    const tools = new ToolRegistry([]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(runtime, input(root, { maxModelCalls: 2 }));

    expect(events).toContainEqual(
      expect.objectContaining({ type: "STOPPED", turn: 1, status: "BLOCKED" }),
    );
    expect(events.some((event) => event.type === "TOOL_FINISHED")).toBe(false);
    expect(checkpoints.get("instance-1")).toMatchObject({
      modelCalls: 2,
      toolCalls: 0,
      turn: 1,
    });
  });

  it("accounts for the repair call when its Provider invocation fails", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [{ type: "TEXT_DELTA", text: "invalid" }, done()],
      new Error("repair provider failed"),
    ]);
    const tools = new ToolRegistry([]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(runtime, input(root, { maxModelCalls: 2 }));

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "STOPPED",
        turn: 1,
        status: "BLOCKED",
        reason: "repair provider failed",
      }),
    );
    expect(provider.calls).toBe(2);
    expect(checkpoints.get("instance-1")).toMatchObject({
      modelCalls: 2,
      toolCalls: 0,
      turn: 1,
    });
  });

  it("saves the final Checkpoint when the Turn budget is exhausted", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [
        {
          type: "TOOL_CALL",
          callId: "call-read",
          name: "fs.read",
          arguments: JSON.stringify({ path: "missing.txt" }),
        },
        done(),
      ],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, { allowedTools: ["fs.read"], maxTurns: 1 }),
    );

    expect(events.at(-2)).toEqual({
      type: "STOPPED",
      turn: 1,
      reason: "maximum turns reached",
      status: "BLOCKED",
    });
    expect(events.at(-1)).toEqual({ type: "CHECKPOINT_SAVED", turn: 1 });
    expect(checkpoints.get("instance-1")).toMatchObject({
      turn: 1,
      modelCalls: 1,
      toolCalls: 1,
    });
  });

  it("saves the final Checkpoint when the model-call budget is exhausted between Turns", async () => {
    const root = await workspace();
    const provider = new ScriptedProvider([
      [
        {
          type: "TOOL_CALL",
          callId: "call-read",
          name: "fs.read",
          arguments: JSON.stringify({ path: "missing.txt" }),
        },
        done(),
      ],
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        allowedTools: ["fs.read"],
        maxTurns: 2,
        maxModelCalls: 1,
      }),
    );

    expect(events.at(-2)).toEqual({
      type: "STOPPED",
      turn: 1,
      reason: "maximum model calls reached",
      status: "BLOCKED",
    });
    expect(events.at(-1)).toEqual({ type: "CHECKPOINT_SAVED", turn: 1 });
    expect(provider.calls).toBe(1);
    expect(checkpoints.get("instance-1")).toMatchObject({
      turn: 1,
      modelCalls: 1,
      toolCalls: 1,
    });
  });

  it("stops safely after repeated identical tool calls without executing them again", async () => {
    const root = await workspace();
    await writeFile(join(root, "existing.txt"), "already known", "utf8");
    const repeatedRead = (callId: string): readonly InternalModelEvent[] => [
      {
        type: "TOOL_CALL",
        callId,
        name: "fs.read",
        arguments: JSON.stringify({ path: "existing.txt" }),
      },
      done(),
    ];
    const provider = new ScriptedProvider([
      repeatedRead("call-1"),
      repeatedRead("call-2"),
      repeatedRead("call-3"),
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        allowedTools: ["fs.read"],
        maxTurns: 5,
        maxModelCalls: 5,
      }),
    );

    expect(events.filter((event) => event.type === "TOOL_FINISHED")).toHaveLength(3);
    const stoppedEvent = events.find((event) => event.type === "STOPPED");
    expect(stoppedEvent).toMatchObject({ turn: 3, status: "BLOCKED" });
    if (!stoppedEvent || stoppedEvent.type !== "STOPPED") throw new Error("missing stop event");
    expect(stoppedEvent.reason).toContain("相同工具调用");
    const duplicateObservation = provider.requests[2]?.messages.find(
      (message) => message.role === "tool" && message.toolCallId === "call-2",
    );
    expect(duplicateObservation).toBeDefined();
    expect(duplicateObservation?.content).toContain("跳过重复工具调用");
    expect(checkpoints.get("instance-1")).toMatchObject({
      turn: 3,
      modelCalls: 3,
      toolCalls: 1,
    });
  });

  it("stops after distinct failed calls make no progress", async () => {
    const root = await workspace();
    const failedRead = (callId: string, path: string): readonly InternalModelEvent[] => [
      {
        type: "TOOL_CALL",
        callId,
        name: "fs.read",
        arguments: JSON.stringify({ path }),
      },
      done(),
    ];
    const provider = new ScriptedProvider([
      failedRead("call-a", "missing-a.txt"),
      failedRead("call-b", "missing-b.txt"),
      failedRead("call-c", "missing-c.txt"),
    ]);
    const tools = new ToolRegistry([readFileTool]);
    const { runtime, checkpoints } = setup(provider, root, tools);

    const events = await collect(
      runtime,
      input(root, {
        allowedTools: ["fs.read"],
        maxTurns: 5,
        maxModelCalls: 5,
      }),
    );

    const stoppedEvent = events.find((event) => event.type === "STOPPED");
    expect(stoppedEvent).toMatchObject({ turn: 3, status: "BLOCKED" });
    if (!stoppedEvent || stoppedEvent.type !== "STOPPED") throw new Error("missing stop event");
    expect(stoppedEvent.reason).toContain("没有产生新证据或有效结果");
    expect(checkpoints.get("instance-1")).toMatchObject({
      turn: 3,
      modelCalls: 3,
      toolCalls: 3,
    });
  });
});