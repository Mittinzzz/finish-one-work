import type { RawMessageStreamEvent } from "@anthropic-ai/sdk/resources/messages/messages";
import type { GenerateContentResponse } from "@google/genai";
import type { ChatCompletionChunk } from "openai/resources/chat/completions/completions";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "../src/runtime/model/providers/anthropic-provider.js";
import { GeminiProvider } from "../src/runtime/model/providers/gemini-provider.js";
import { OpenAICompatibleProvider } from "../src/runtime/model/providers/openai-compatible-provider.js";
import { OpenAIProvider } from "../src/runtime/model/providers/openai-provider.js";
import type { InternalModelEvent, InternalModelRequest } from "../src/runtime/model/types.js";

function request(model: string): InternalModelRequest {
  return {
    model,
    messages: [
      { role: "system", content: "system", toolCalls: [] },
      { role: "user", content: "read file", toolCalls: [] },
    ],
    tools: [
      {
        name: "fs.read",
        description: "read a file",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ],
    maxOutputTokens: 256,
    timeoutMs: 5_000,
    allowParallelToolCalls: false,
    metadata: {},
  };
}

async function collect(stream: AsyncIterable<InternalModelEvent>): Promise<InternalModelEvent[]> {
  const events: InternalModelEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function openAIEvent(value: unknown): ResponseStreamEvent {
  return value as ResponseStreamEvent;
}

function anthropicEvent(value: unknown): RawMessageStreamEvent {
  return value as RawMessageStreamEvent;
}

function geminiResponse(value: unknown): GenerateContentResponse {
  return value as GenerateContentResponse;
}

function compatibleChunk(value: unknown): ChatCompletionChunk {
  return value as ChatCompletionChunk;
}

describe("model provider contracts", () => {
  it("maps OpenAI Responses text, call id, tool name, usage and finish reason", async () => {
    let capturedRequest = "";
    const provider = new OpenAIProvider({
      client: {
        responses: {
          create(body) {
            capturedRequest = JSON.stringify(body);
            return Promise.resolve((async function* () {
              await Promise.resolve();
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
                type: "response.function_call_arguments.delta",
                item_id: "item-1",
                output_index: 0,
                sequence_number: 2,
                delta: "{\"path\":",
              });
              yield openAIEvent({
                type: "response.function_call_arguments.done",
                item_id: "item-1",
                output_index: 0,
                sequence_number: 3,
                name: "fs__read",
                arguments: "{\"path\":\"a.txt\"}",
              });
              yield openAIEvent({
                type: "response.output_text.delta",
                item_id: "msg-1",
                output_index: 1,
                content_index: 0,
                sequence_number: 4,
                delta: "ok",
                logprobs: [],
              });
              yield openAIEvent({
                type: "response.completed",
                sequence_number: 5,
                response: {
                  id: "resp-1",
                  model: "gpt-5-mini",
                  status: "completed",
                  usage: {
                    input_tokens: 10,
                    output_tokens: 4,
                    total_tokens: 14,
                    input_tokens_details: { cached_tokens: 2 },
                    output_tokens_details: { reasoning_tokens: 0 },
                  },
                },
              });
            })());
          },
        },
      },
    });

    const events = await collect(provider.stream(request("gpt-5-mini")));

    expect(capturedRequest).toContain('"name":"fs__read"');
    expect(events).toContainEqual({
      type: "TOOL_CALL",
      callId: "call-1",
      name: "fs.read",
      arguments: "{\"path\":\"a.txt\"}",
    });
    expect(events).toContainEqual({ type: "TEXT_DELTA", text: "ok" });
    expect(events).toContainEqual({
      type: "USAGE",
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14, cachedInputTokens: 2 },
    });
    expect(events.at(-1)).toMatchObject({
      type: "DONE",
      finishReason: "completed",
      responseId: "resp-1",
    });
  });

  it("maps Anthropic tool input deltas and includes cached tokens in input usage", async () => {
    const provider = new AnthropicProvider({
      client: {
        messages: {
          create() {
            return Promise.resolve((async function* () {
              await Promise.resolve();
              yield anthropicEvent({
                type: "message_start",
                message: {
                  id: "msg-1",
                  usage: {
                    input_tokens: 10,
                    output_tokens: 1,
                    cache_creation_input_tokens: 2,
                    cache_read_input_tokens: 3,
                  },
                },
              });
              yield anthropicEvent({
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "call-1", name: "fs__read", input: {} },
              });
              yield anthropicEvent({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "{\"path\":\"a.txt\"}" },
              });
              yield anthropicEvent({ type: "content_block_stop", index: 0 });
              yield anthropicEvent({
                type: "message_delta",
                delta: { stop_reason: "tool_use" },
                usage: {
                  output_tokens: 4,
                  cache_creation_input_tokens: 2,
                  cache_read_input_tokens: 3,
                },
              });
              yield anthropicEvent({ type: "message_stop" });
            })());
          },
        },
      },
    });

    const events = await collect(provider.stream(request("claude-sonnet-4-6")));

    expect(events).toContainEqual({
      type: "TOOL_CALL",
      callId: "call-1",
      name: "fs.read",
      arguments: "{\"path\":\"a.txt\"}",
    });
    expect(events).toContainEqual({
      type: "USAGE",
      usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19, cachedInputTokens: 5 },
    });
    expect(events.at(-1)).toMatchObject({ type: "DONE", finishReason: "tool_use" });
  });

  it("maps Gemini text, function calls, usage and finish reason", async () => {
    let capturedRequest = "";
    const provider = new GeminiProvider({
      client: {
        models: {
          generateContentStream(params) {
            capturedRequest = JSON.stringify(params);
            return Promise.resolve((async function* () {
              await Promise.resolve();
              yield geminiResponse({
                text: "ok",
                responseId: "resp-1",
                functionCalls: [{ id: "call-1", name: "fs__read", args: { path: "a.txt" } }],
                candidates: [{ finishReason: "STOP" }],
                usageMetadata: {
                  promptTokenCount: 7,
                  candidatesTokenCount: 3,
                  totalTokenCount: 10,
                  cachedContentTokenCount: 1,
                },
              });
            })());
          },
        },
      },
    });

    const events = await collect(provider.stream(request("gemini-2.5-flash")));

    expect(capturedRequest).toContain('"name":"fs__read"');
    expect(events).toContainEqual({ type: "TEXT_DELTA", text: "ok" });
    expect(events).toContainEqual({
      type: "TOOL_CALL",
      callId: "call-1",
      name: "fs.read",
      arguments: "{\"path\":\"a.txt\"}",
    });
    expect(events).toContainEqual({
      type: "USAGE",
      usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10, cachedInputTokens: 1 },
    });
    expect(events.at(-1)).toMatchObject({ type: "DONE", finishReason: "STOP" });
  });

  it.each(["deepseek-chat", "qwen-plus"])(
    "maps %s OpenAI-compatible fragmented tool calls and usage",
    async (model) => {
      const provider = new OpenAICompatibleProvider({
        baseURL: "https://example.invalid/v1",
        apiKeyEnv: "TEST_API_KEY",
        client: {
          chat: {
            completions: {
              create() {
                return Promise.resolve((async function* () {
                  await Promise.resolve();
                  yield compatibleChunk({
                    id: "chat-1",
                    model,
                    created: 1,
                    object: "chat.completion.chunk",
                    choices: [
                      {
                        index: 0,
                        finish_reason: null,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: "call-1",
                              type: "function",
                              function: { name: "fs__", arguments: "{\"path\":" },
                            },
                          ],
                        },
                      },
                    ],
                  });
                  yield compatibleChunk({
                    id: "chat-1",
                    model,
                    created: 1,
                    object: "chat.completion.chunk",
                    choices: [
                      {
                        index: 0,
                        finish_reason: "tool_calls",
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              type: "function",
                              function: { name: "read", arguments: "\"a.txt\"}" },
                            },
                          ],
                        },
                      },
                    ],
                  });
                  yield compatibleChunk({
                    id: "chat-1",
                    model,
                    created: 1,
                    object: "chat.completion.chunk",
                    choices: [],
                    usage: {
                      prompt_tokens: 8,
                      completion_tokens: 2,
                      total_tokens: 10,
                      prompt_tokens_details: { cached_tokens: 1, audio_tokens: 0 },
                      completion_tokens_details: {
                        accepted_prediction_tokens: 0,
                        rejected_prediction_tokens: 0,
                        audio_tokens: 0,
                        reasoning_tokens: 0,
                      },
                    },
                  });
                })());
              },
            },
          },
        },
      });

      const events = await collect(provider.stream(request(model)));

      expect(events).toContainEqual({
        type: "TOOL_CALL",
        callId: "call-1",
        name: "fs.read",
        arguments: "{\"path\":\"a.txt\"}",
      });
      expect(events).toContainEqual({
        type: "USAGE",
        usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10, cachedInputTokens: 1 },
      });
      expect(events.at(-1)).toMatchObject({ type: "DONE", finishReason: "tool_calls" });
    },
  );

  it("preserves DeepSeek reasoning content across tool-call messages", async () => {
    let capturedRequest: unknown;
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://example.invalid/v1",
      apiKeyEnv: "TEST_API_KEY",
      client: {
        chat: {
          completions: {
            create(body) {
              capturedRequest = body;
              return Promise.resolve((async function* () {
                await Promise.resolve();
                yield compatibleChunk({
                  id: "chat-thinking",
                  model: "deepseek-thinking",
                  created: 1,
                  object: "chat.completion.chunk",
                  choices: [
                    {
                      index: 0,
                      finish_reason: null,
                      delta: { reasoning_content: "先检查目录" },
                    },
                  ],
                });
                yield compatibleChunk({
                  id: "chat-thinking",
                  model: "deepseek-thinking",
                  created: 1,
                  object: "chat.completion.chunk",
                  choices: [{ index: 0, finish_reason: "stop", delta: {} }],
                });
              })());
            },
          },
        },
      },
    });
    const thinkingRequest = request("deepseek-thinking");
    thinkingRequest.messages.push(
      {
        role: "assistant",
        content: "",
        reasoningContent: "需要读取文件",
        toolCalls: [
          { callId: "call-1", name: "fs.read", arguments: "{\"path\":\"a.txt\"}" },
        ],
      },
      {
        role: "tool",
        content: "file content",
        toolCallId: "call-1",
        toolName: "fs.read",
        toolCalls: [],
      },
    );

    const events = await collect(provider.stream(thinkingRequest));

    expect(events).toContainEqual({ type: "REASONING_DELTA", text: "先检查目录" });
    const messages = (capturedRequest as { messages?: unknown[] } | undefined)?.messages;
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          reasoning_content: "需要读取文件",
          tool_calls: [expect.objectContaining({ id: "call-1" })],
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call-1" }),
      ]),
    );
  });

  it.each([
    {
      name: "OpenAI",
      envName: "OPENAI_API_KEY",
      message: "OPENAI_API_KEY is not configured",
      create: () => new OpenAIProvider(),
    },
    {
      name: "Anthropic",
      envName: "ANTHROPIC_API_KEY",
      message: "ANTHROPIC_API_KEY is not configured",
      create: () => new AnthropicProvider(),
    },
    {
      name: "Gemini",
      envName: "GEMINI_API_KEY",
      message: "GEMINI_API_KEY is not configured",
      create: () => new GeminiProvider(),
    },
    {
      name: "OpenAI-compatible",
      envName: "TEST_COMPATIBLE_API_KEY",
      message: "TEST_COMPATIBLE_API_KEY is not configured",
      create: () =>
        new OpenAICompatibleProvider({
          baseURL: "https://example.invalid/v1",
          apiKeyEnv: "TEST_COMPATIBLE_API_KEY",
        }),
    },
  ])("returns a local authentication error for $name when its key is missing", async ({
    envName,
    message,
    create,
  }) => {
    const previous = process.env[envName];
    delete process.env[envName];
    try {
      const events = await collect(create().stream(request("test-model")));
      expect(events).toEqual([
        {
          type: "ERROR",
          code: "AUTHENTICATION",
          message,
          retryable: false,
        },
      ]);
    } finally {
      if (previous === undefined) delete process.env[envName];
      else process.env[envName] = previous;
    }
  });

  it("maps provider failures to a retryable unified error event", async () => {
    const provider = new OpenAICompatibleProvider({
      baseURL: "https://example.invalid/v1",
      apiKeyEnv: "TEST_API_KEY",
      client: {
        chat: {
          completions: {
            create() {
              return Promise.reject(Object.assign(new Error("rate limit"), { status: 429 }));
            },
          },
        },
      },
    });

    const events = await collect(provider.stream(request("deepseek-chat")));

    expect(events).toEqual([
      {
        type: "ERROR",
        code: "RATE_LIMIT",
        message: "rate limit",
        retryable: true,
        status: 429,
      },
    ]);
  });
});