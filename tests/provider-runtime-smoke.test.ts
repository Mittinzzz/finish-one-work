import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages/messages";
import type { GenerateContentResponse } from "@google/genai";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import { RoleRegistry } from "../src/agent/roles/registry.js";
import { ToolPermissionPolicy } from "../src/policy/tool-permission-policy.js";
import { ModelInvoker } from "../src/runtime/model/model-invoker.js";
import { ModelProviderRegistry } from "../src/runtime/model/provider-registry.js";
import { AnthropicProvider } from "../src/runtime/model/providers/anthropic-provider.js";
import { GeminiProvider } from "../src/runtime/model/providers/gemini-provider.js";
import { OpenAIProvider } from "../src/runtime/model/providers/openai-provider.js";
import type { ModelProvider, ModelProviderId } from "../src/runtime/model/types.js";
import { FileArtifactStore } from "../src/runtime/react/artifact-store.js";
import { InMemoryReActCheckpointStore } from "../src/runtime/react/checkpoint-store.js";
import { StructuredDecisionEngine } from "../src/runtime/react/decision-engine.js";
import { ReActRuntime } from "../src/runtime/react/react-runtime.js";
import type { AgentEvent } from "../src/runtime/react/types.js";
import { readFileTool } from "../src/tools/filesystem/read-file-tool.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";

const FINAL = JSON.stringify({
  decision: "RETURN_RESULT",
  reason: "已读取目标文件",
  expectedProgress: "返回只读调查结果",
  payload: { summary: "content inspected", evidence: ["fs.read"], remainingRisks: [] },
  fallback: "若内容不足则继续读取",
});

function openAIEvent(value: unknown): ResponseStreamEvent {
  return value as ResponseStreamEvent;
}
function anthropicEvent(value: unknown): RawMessageStreamEvent {
  return value as RawMessageStreamEvent;
}
function geminiResponse(value: unknown): GenerateContentResponse {
  return value as GenerateContentResponse;
}

function openAIProvider(): ModelProvider {
  let call = 0;
  return new OpenAIProvider({
    client: {
      responses: {
        create() {
          call += 1;
          return Promise.resolve((async function* () {
            await Promise.resolve();
            if (call === 1) {
              yield openAIEvent({
                type: "response.output_item.added",
                output_index: 0,
                sequence_number: 1,
                item: {
                  type: "function_call",
                  id: "item-1",
                  call_id: "call-1",
                  name: "fs__read",
                  arguments: "",
                  status: "in_progress",
                },
              });
              yield openAIEvent({
                type: "response.function_call_arguments.done",
                item_id: "item-1",
                output_index: 0,
                sequence_number: 2,
                name: "fs__read",
                arguments: "{\"path\":\"target.txt\"}",
              });
            } else {
              yield openAIEvent({
                type: "response.output_text.delta",
                item_id: "msg-1",
                output_index: 0,
                content_index: 0,
                sequence_number: 1,
                delta: FINAL,
                logprobs: [],
              });
            }
            yield openAIEvent({
              type: "response.completed",
              sequence_number: 3,
              response: { id: `resp-${call}`, model: "gpt-5-mini", status: "completed" },
            });
          })());
        },
      },
    },
  });
}

function anthropicProvider(): ModelProvider {
  let call = 0;
  return new AnthropicProvider({
    client: {
      messages: {
        create() {
          call += 1;
          return Promise.resolve((async function* () {
            await Promise.resolve();
            yield anthropicEvent({
              type: "message_start",
              message: {
                id: `msg-${call}`,
                usage: {
                  input_tokens: 1,
                  output_tokens: 0,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
              },
            });
            if (call === 1) {
              yield anthropicEvent({
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call-1", name: "fs__read", input: {} },
              });
              yield anthropicEvent({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "{\"path\":\"target.txt\"}" },
              });
              yield anthropicEvent({ type: "content_block_stop", index: 0 });
            } else {
              yield anthropicEvent({
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: FINAL },
              });
            }
            yield anthropicEvent({
              type: "message_delta",
              delta: { stop_reason: call === 1 ? "tool_use" : "end_turn" },
              usage: {
                output_tokens: 1,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            });
            yield anthropicEvent({ type: "message_stop" });
          })());
        },
      },
    },
  });
}

function geminiProvider(): ModelProvider {
  let call = 0;
  return new GeminiProvider({
    client: {
      models: {
        generateContentStream() {
          call += 1;
          return Promise.resolve((async function* () {
            await Promise.resolve();
            yield geminiResponse(
              call === 1
                ? {
                    functionCalls: [
                      { id: "call-1", name: "fs__read", args: { path: "target.txt" } },
                    ],
                    candidates: [{ finishReason: "STOP" }],
                  }
                : { text: FINAL, candidates: [{ finishReason: "STOP" }] },
            );
          })());
        },
      },
    },
  });
}

async function run(provider: ModelProvider, providerId: ModelProviderId): Promise<AgentEvent[]> {
  const root = await mkdtemp(join(tmpdir(), `finish-${providerId}-`));
  await writeFile(join(root, "target.txt"), "provider-neutral", "utf8");
  const tools = new ToolRegistry([readFileTool]);
  const roles = new RoleRegistry();
  const runtime = new ReActRuntime(
    new StructuredDecisionEngine(
      new ModelInvoker(new ModelProviderRegistry([provider])),
    ),
    tools,
    roles,
    new ToolPermissionPolicy(roles, tools),
    new InMemoryReActCheckpointStore(),
    new FileArtifactStore(join(root, ".finish")),
  );
  const events: AgentEvent[] = [];
  for await (const event of runtime.run({
    taskId: "task-1",
    instanceId: "instance-1",
    iterationId: "iteration-1",
    roleId: "explorer",
    objective: "读取 target.txt 并返回结果",
    workspacePath: root,
    providerId,
    model: "test-model",
    allowedTools: ["fs.read"],
    allowedRiskLevels: ["read"],
    maxTurns: 3,
    maxToolCalls: 2,
    maxModelCalls: 3,
    messages: [],
  })) {
    events.push(event);
  }
  return events;
}

describe("provider-neutral ReAct Runtime smoke", () => {
  const cases: ReadonlyArray<readonly [ModelProviderId, () => ModelProvider]> = [
    ["openai", openAIProvider],
    ["anthropic", anthropicProvider],
    ["gemini", geminiProvider],
  ];

  it.each(cases)("runs the same read-only tool loop with %s", async (providerId, factory) => {
    const events = await run(factory(), providerId);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "TOOL_FINISHED", toolName: "fs.read", ok: true }),
    );
    const result = events.find((event) => event.type === "RESULT");
    expect(result?.type).toBe("RESULT");
    if (!result || result.type !== "RESULT") throw new Error("missing result event");
    expect(result.payload.summary).toBe("content inspected");
    expect(events.some((event) => event.type === "STOPPED")).toBe(false);
  });
});
