import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
import { StructuredDecisionEngine } from "../src/runtime/react/decision-engine.js";
import { ReActRuntime } from "../src/runtime/react/react-runtime.js";
import { SideEffectLedger } from "../src/runtime/react/side-effect-ledger.js";
import { SqliteReActCheckpointStore } from "../src/runtime/react/sqlite-checkpoint-store.js";
import type { AgentEvent, ReActRunInput } from "../src/runtime/react/types.js";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { openDatabase } from "../src/storage/database.js";
import { ResumeRepository } from "../src/storage/resume-repository.js";

class ScriptedProvider implements ModelProvider {
  public readonly id = "openai-compatible" as const;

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
    void request;
    const script = this.scripts[0] ?? [];
    this.scripts = this.scripts.slice(1);
    if (script instanceof Error) throw script;
    for (const event of script) yield event;
  }
}

function done(): InternalModelEvent {
  return { type: "DONE", finishReason: "stop", providerMetadata: {} };
}

function resultDecision(summary: string): string {
  return JSON.stringify({
    decision: "RETURN_RESULT",
    reason: "局部目标已完成",
    expectedProgress: "提供可复查结果",
    payload: { summary, evidence: ["tool evidence"], remainingRisks: [] },
    fallback: "若验证失败则返回父 Orchestrator",
  });
}

function editCall(callId: string): InternalModelEvent {
  return {
    type: "TOOL_CALL",
    callId,
    name: "fs.edit",
    arguments: JSON.stringify({ path: "notes.txt", content: "final-content" }),
  };
}

function input(root: string, overrides: Partial<ReActRunInput> = {}): ReActRunInput {
  return {
    taskId: "task-m4-dedup",
    instanceId: "agent-worker-1",
    iterationId: "iteration-1",
    roleId: "worker",
    objective: "把 notes.txt 改成 final-content",
    workspacePath: root,
    providerId: "openai-compatible",
    model: "test-model",
    allowedTools: ["fs.edit"],
    allowedRiskLevels: ["read", "write"],
    maxTurns: 4,
    maxToolCalls: 4,
    maxModelCalls: 4,
    messages: [],
    ...overrides,
  };
}

async function collect(
  runtime: ReActRuntime,
  runInput: ReActRunInput,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of runtime.run(runInput)) events.push(event);
  return events;
}

describe("M4 side-effect dedup across run interruption", () => {
  it("does not re-execute a confirmed high-risk side effect after resuming", async () => {
    const root = await mkdtemp(join(tmpdir(), "finish-m4-dedup-"));
    await writeFile(join(root, "notes.txt"), "draft", "utf8");
    const databasePath = join(root, "finish.db");

    const tools = new ToolRegistry([editFileTool, readFileTool]);
    const roles = new RoleRegistry();

    const openProcess = (provider: ModelProvider) => {
      const database = openDatabase({ databasePath });
      const resume = new ResumeRepository(database.db);
      const ledger = new SideEffectLedger(resume);
      const checkpoints = new SqliteReActCheckpointStore(resume);
      const runtime = new ReActRuntime(
        new StructuredDecisionEngine(new ModelInvoker(new ModelProviderRegistry([provider]))),
        tools,
        roles,
        new ToolPermissionPolicy(roles, tools),
        checkpoints,
        new FileArtifactStore(join(root, ".finish")),
        ledger,
      );
      return { runtime, ledger, close: () => database.close() };
    };

    // 进程 1：执行 fs.edit（高风险副作用）并记录在案。
    const phase1 = openProcess(
      new ScriptedProvider([
        [editCall("call-1"), done()],
        [{ type: "TEXT_DELTA", text: resultDecision("已写入 final-content") }, done()],
      ]),
    );
    try {
      const events = await collect(phase1.runtime, input(root));
      const toolFinished = events.find((event) => event.type === "TOOL_FINISHED");
      expect(toolFinished?.type === "TOOL_FINISHED" ? toolFinished.ok : null).toBe(true);
      const content = await readFile(join(root, "notes.txt"), "utf8");
      expect(content).toBe("final-content");
      // 副作用账本恰好一条记录。
      const effects = phase1.ledger.listTaskEffects("task-m4-dedup");
      expect(effects).toHaveLength(1);
      expect(effects[0]?.toolName).toBe("fs.edit");
      const effectKeys = phase1.ledger.executedKeys("task-m4-dedup", "agent-worker-1");
      expect(effectKeys).toHaveLength(1);
    } finally {
      phase1.close(); // “进程退出”
    }

    // 进程 2：重启后模型再次请求完全相同的 fs.edit 调用。
    const phase2 = openProcess(
      new ScriptedProvider([
        [editCall("call-2"), done()],
        [{ type: "TEXT_DELTA", text: resultDecision("基于已有副作用返回结果") }, done()],
      ]),
    );
    try {
      const executedEffectKeys = [
        ...phase2.ledger.executedKeys("task-m4-dedup", "agent-worker-1"),
      ];
      const events = await collect(
        phase2.runtime,
        input(root, {
          // 恢复运行：注入上一进程已执行的副作用键。
          executedEffectKeys,
        }),
      );

      const toolEvents = events.filter((event) => event.type === "TOOL_FINISHED");
      expect(toolEvents).toHaveLength(1);
      const observation =
        toolEvents[0]?.type === "TOOL_FINISHED" ? toolEvents[0].observation : "";
      expect(observation).toContain("恢复运行");
      expect(observation).toContain("跳过");

      // 文件内容保持第一次写入的结果（副作用没有重复执行）。
      const content = await readFile(join(root, "notes.txt"), "utf8");
      expect(content).toBe("final-content");

      // 账本依然只有一条：重复调用没有产生新副作用。
      const effects = phase2.ledger.listTaskEffects("task-m4-dedup");
      expect(effects).toHaveLength(1);

      // 运行以正常结果结束（没有因去重而卡死）。
      const finalResult = events.find((event) => event.type === "RESULT");
      expect(finalResult).toBeDefined();
    } finally {
      phase2.close();
    }
  });
});
