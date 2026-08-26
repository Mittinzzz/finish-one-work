/**
 * M2 在线 API 冒烟（DeepSeek / OpenAI-compatible）：
 * 真实模型完成一次"读取文件 → 返回结构化结果"的只读工具调用循环。
 * 用法：FINISH_OPENAI_COMPATIBLE_API_KEY_ENV=DEEPSEEK_API_KEY tsx scripts/m2-online-smoke.ts
 */
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../src/runtime/react/types.js";

async function main(): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error("DEEPSEEK_API_KEY 未配置（参考 ~/.finish/model-keys.env）");
  }

  const { RoleRegistry } = await import("../src/agent/roles/registry.js");
  const { ToolPermissionPolicy } = await import("../src/policy/tool-permission-policy.js");
  const { ModelInvoker } = await import("../src/runtime/model/model-invoker.js");
  const { createDefaultModelProviders } = await import("../src/runtime/model/create-providers.js");
  const { FileArtifactStore } = await import("../src/runtime/react/artifact-store.js");
  const { InMemoryReActCheckpointStore } = await import("../src/runtime/react/checkpoint-store.js");
  const { StructuredDecisionEngine } = await import("../src/runtime/react/decision-engine.js");
  const { ReActRuntime } = await import("../src/runtime/react/react-runtime.js");
  const { readFileTool } = await import("../src/tools/filesystem/read-file-tool.js");
  const { ToolRegistry } = await import("../src/tools/registry/tool-registry.js");

  const root = await mkdtemp(join(tmpdir(), "finish-online-smoke-"));
  await writeFile(join(root, "target.txt"), "finish-online-smoke-v1", "utf8");

  const tools = new ToolRegistry([readFileTool]);
  const roles = new RoleRegistry();
  const runtime = new ReActRuntime(
    new StructuredDecisionEngine(new ModelInvoker(createDefaultModelProviders())),
    tools,
    roles,
    new ToolPermissionPolicy(roles, tools),
    new InMemoryReActCheckpointStore(),
    new FileArtifactStore(join(root, ".finish")),
  );

  const events: AgentEvent[] = [];
  for await (const event of runtime.run({
    taskId: "online-smoke-task",
    instanceId: "online-smoke-instance",
    iterationId: "online-smoke-iteration",
    roleId: "explorer",
    objective: "读取 target.txt 并返回其内容摘要",
    workspacePath: root,
    providerId: "openai-compatible",
    model: process.env.FINISH_OPENAI_COMPATIBLE_MODEL ?? "deepseek-chat",
    allowedTools: ["fs.read"],
    allowedRiskLevels: ["read"],
    maxTurns: 4,
    maxToolCalls: 2,
    maxModelCalls: 4,
    messages: [],
  })) {
    events.push(event);
  }

  const toolOk = events.some(
    (event) => event.type === "TOOL_FINISHED" && event.ok && event.toolName === "fs.read",
  );
  const result = events.find((event) => event.type === "RESULT");
  const stopped = events.find((event) => event.type === "STOPPED");

  console.log(
    JSON.stringify(
      {
        provider: "openai-compatible",
        model: process.env.FINISH_OPENAI_COMPATIBLE_MODEL ?? "deepseek-chat",
        toolCallSucceeded: toolOk,
        returnedResult: result !== undefined,
        resultSummary: result && result.type === "RESULT" ? result.payload.summary : null,
        stoppedReason: stopped ? stopped.reason : null,
        turnCount: events.filter((event) => event.type === "TURN_STARTED").length,
        usage: events.find((event) => event.type === "MODEL_FINISHED")?.usage ?? null,
      },
      null,
      2,
    ),
  );

  if (!toolOk || !result) {
    process.exitCode = 1;
    throw new Error("在线冒烟未通过：工具调用或结果返回失败");
  }
}

main().catch((error) => {
  console.error(`在线冒烟失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
