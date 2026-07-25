import Anthropic from "@anthropic-ai/sdk";
import type {
  ContentBlockParam,
  MessageCreateParamsStreaming,
  MessageParam,
  RawMessageStreamEvent,
  Tool,
} from "@anthropic-ai/sdk/resources/messages/messages";
import type {
  InternalModelEvent,
  InternalModelMessage,
  InternalModelRequest,
  ModelCapabilities,
  ModelProvider,
} from "../types.js";
import { normalizeProviderError } from "../errors.js";
import { createProviderToolNames, type ProviderToolNames } from "../tool-name.js";

export interface AnthropicMessagesClient {
  messages: {
    create(
      body: MessageCreateParamsStreaming,
      options?: { signal?: AbortSignal },
    ): PromiseLike<AsyncIterable<RawMessageStreamEvent>>;
  };
}

export interface AnthropicProviderOptions {
  apiKey?: string;
  client?: AnthropicMessagesClient;
}

interface PendingToolCall {
  callId: string;
  name: string;
  arguments: string;
}

function contentForMessage(
  message: InternalModelMessage,
  names: ProviderToolNames,
): ContentBlockParam[] | string {
  if (message.role === "tool") {
    if (!message.toolCallId) {
      throw new Error("tool message requires toolCallId");
    }
    return [
      {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content,
      },
    ];
  }
  const blocks: ContentBlockParam[] = [];
  if (message.content) {
    blocks.push({ type: "text", text: message.content });
  }
  for (const call of message.toolCalls) {
    const input: unknown = (() => {
      try {
        const parsed: unknown = JSON.parse(call.arguments);
        return parsed;
      } catch {
        return { raw: call.arguments };
      }
    })();
    blocks.push({
      type: "tool_use",
      id: call.callId,
      name: names.toProvider(call.name),
      input,
    });
  }
  return blocks.length === 1 && blocks[0]?.type === "text" ? message.content : blocks;
}

function toAnthropicMessages(
  messages: readonly InternalModelMessage[],
  names: ProviderToolNames,
): {
  system: string;
  messages: MessageParam[];
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  return {
    system,
    messages: messages
      .filter((message) => message.role !== "system")
      .map((message): MessageParam => ({
        role: message.role === "assistant" ? "assistant" : "user",
        content: contentForMessage(message, names),
      })),
  };
}

function capabilitiesForModel(model: string): ModelCapabilities {
  const lower = model.toLowerCase();
  return {
    toolCalling: true,
    parallelToolCalling: true,
    structuredOutput: true,
    reasoning: !lower.includes("haiku"),
    imageInput: true,
    resumableResponse: false,
  };
}

export class AnthropicProvider implements ModelProvider {
  public readonly id = "anthropic" as const;
  readonly #client: AnthropicMessagesClient;
  readonly #hasCredentials: boolean;

  public constructor(options: AnthropicProviderOptions = {}) {
    const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
    this.#hasCredentials = options.client !== undefined || apiKey !== undefined;
    this.#client =
      options.client ??
      new Anthropic({
        apiKey: apiKey ?? "missing-api-key",
      });
  }

  public capabilities(model: string): Promise<ModelCapabilities> {
    return Promise.resolve(capabilitiesForModel(model));
  }

  public async *stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent> {
    if (!this.#hasCredentials) {
      yield {
        type: "ERROR",
        code: "AUTHENTICATION",
        message: "ANTHROPIC_API_KEY is not configured",
        retryable: false,
      };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
    const pending = new Map<number, PendingToolCall>();
    const names = createProviderToolNames(this.id, request.tools);
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let finishReason = "end_turn";
    let responseId: string | undefined;
    try {
      const converted = toAnthropicMessages(request.messages, names);
      const tools: Tool[] = request.tools.map((tool) => ({
        name: names.toProvider(tool.name),
        description: tool.description,
        input_schema: {
          type: "object",
          ...tool.inputSchema,
        },
        strict: true,
      }));
      const stream = await this.#client.messages.create(
        {
          model: request.model,
          messages: converted.messages,
          ...(converted.system ? { system: converted.system } : {}),
          ...(tools.length > 0
            ? {
                tools,
                tool_choice: {
                  type: "auto" as const,
                  disable_parallel_tool_use: !request.allowParallelToolCalls,
                },
              }
            : {}),
          max_tokens: request.maxOutputTokens,
          stream: true,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.responseSchema
            ? {
                output_config: {
                  format: {
                    type: "json_schema" as const,
                    schema: request.responseSchema,
                  },
                },
              }
            : {}),
        },
        { signal: controller.signal },
      );
      for await (const event of stream) {
        if (event.type === "message_start") {
          responseId = event.message.id;
          cachedInputTokens =
            (event.message.usage.cache_creation_input_tokens ?? 0) +
            (event.message.usage.cache_read_input_tokens ?? 0);
          inputTokens = event.message.usage.input_tokens + cachedInputTokens;
          outputTokens = event.message.usage.output_tokens;
        } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          pending.set(event.index, {
            callId: event.content_block.id,
            name: names.toInternal(event.content_block.name),
            arguments: "",
          });
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "TEXT_DELTA", text: event.delta.text };
        } else if (event.type === "content_block_delta" && event.delta.type === "input_json_delta") {
          const call = pending.get(event.index);
          if (call) {
            call.arguments += event.delta.partial_json;
            yield {
              type: "TOOL_CALL_DELTA",
              callId: call.callId,
              name: call.name,
              argumentsDelta: event.delta.partial_json,
            };
          }
        } else if (event.type === "content_block_stop") {
          const call = pending.get(event.index);
          if (call) {
            yield {
              type: "TOOL_CALL",
              callId: call.callId,
              name: call.name,
              arguments: call.arguments || "{}",
            };
            pending.delete(event.index);
          }
        } else if (event.type === "message_delta") {
          finishReason = event.delta.stop_reason ?? finishReason;
          outputTokens = event.usage.output_tokens;
          cachedInputTokens = Math.max(
            cachedInputTokens,
            (event.usage.cache_creation_input_tokens ?? 0) +
              (event.usage.cache_read_input_tokens ?? 0),
          );
        } else if (event.type === "message_stop") {
          yield {
            type: "USAGE",
            usage: {
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
              cachedInputTokens,
            },
          };
          yield {
            type: "DONE",
            finishReason,
            ...(responseId ? { responseId } : {}),
            providerMetadata: { model: request.model },
          };
        }
      }
    } catch (error) {
      yield normalizeProviderError(this.id, error).toEvent();
    } finally {
      clearTimeout(timeout);
    }
  }
}