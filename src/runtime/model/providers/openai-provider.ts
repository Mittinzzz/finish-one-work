import OpenAI from "openai";
import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseStreamEvent,
} from "openai/resources/responses/responses";
import type {
  InternalModelEvent,
  InternalModelMessage,
  InternalModelRequest,
  ModelCapabilities,
  ModelProvider,
} from "../types.js";
import { normalizeProviderError } from "../errors.js";
import { createProviderToolNames, type ProviderToolNames } from "../tool-name.js";

export interface OpenAIResponsesClient {
  responses: {
    create(
      body: ResponseCreateParamsStreaming,
      options?: { signal?: AbortSignal },
    ): PromiseLike<AsyncIterable<ResponseStreamEvent>>;
  };
}

export interface OpenAIProviderOptions {
  apiKey?: string;
  client?: OpenAIResponsesClient;
  organization?: string;
  project?: string;
}

function toResponseInput(
  messages: readonly InternalModelMessage[],
  names: ProviderToolNames,
): ResponseInputItem[] {
  const input: ResponseInputItem[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      if (!message.toolCallId) {
        throw new Error("tool message requires toolCallId");
      }
      input.push({
        type: "function_call_output",
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }
    if (message.content || message.toolCalls.length === 0) {
      input.push({ role: message.role, content: message.content });
    }
    for (const call of message.toolCalls) {
      input.push({
        type: "function_call",
        call_id: call.callId,
        name: names.toProvider(call.name),
        arguments: call.arguments,
      });
    }
  }
  return input;
}

function capabilityForModel(model: string): ModelCapabilities {
  const lower = model.toLowerCase();
  return {
    toolCalling: true,
    parallelToolCalling: true,
    structuredOutput: true,
    reasoning: lower.startsWith("o") || lower.startsWith("gpt-5"),
    imageInput: true,
    resumableResponse: true,
  };
}

export class OpenAIProvider implements ModelProvider {
  public readonly id = "openai" as const;
  readonly #client: OpenAIResponsesClient;
  readonly #hasCredentials: boolean;

  public constructor(options: OpenAIProviderOptions = {}) {
    const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
    this.#hasCredentials = options.client !== undefined || apiKey !== undefined;
    this.#client =
      options.client ??
      new OpenAI({
        apiKey: apiKey ?? "missing-api-key",
        ...(options.organization ? { organization: options.organization } : {}),
        ...(options.project ? { project: options.project } : {}),
      });
  }

  public capabilities(model: string): Promise<ModelCapabilities> {
    return Promise.resolve(capabilityForModel(model));
  }

  public async *stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent> {
    if (!this.#hasCredentials) {
      yield {
        type: "ERROR",
        code: "AUTHENTICATION",
        message: "OPENAI_API_KEY is not configured",
        retryable: false,
      };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
    const calls = new Map<string, { callId: string; name: string }>();
    const names = createProviderToolNames(this.id, request.tools);
    try {
      const stream = await this.#client.responses.create(
        {
          model: request.model,
          input: toResponseInput(request.messages, names),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((tool) => ({
                  type: "function" as const,
                  name: names.toProvider(tool.name),
                  description: tool.description,
                  parameters: tool.inputSchema,
                  strict: true,
                })),
                parallel_tool_calls: request.allowParallelToolCalls,
              }
            : {}),
          max_output_tokens: request.maxOutputTokens,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.responseSchema
            ? {
                text: {
                  format: {
                    type: "json_schema" as const,
                    name: "finish_response",
                    strict: true,
                    schema: request.responseSchema,
                  },
                },
              }
            : {}),
          stream: true,
        },
        { signal: controller.signal },
      );
      for await (const event of stream) {
        if (event.type === "response.output_text.delta") {
          yield { type: "TEXT_DELTA", text: event.delta };
        } else if (event.type === "response.output_item.added" && event.item.type === "function_call") {
          calls.set(event.item.id ?? event.item.call_id, {
            callId: event.item.call_id,
            name: names.toInternal(event.item.name),
          });
        } else if (event.type === "response.function_call_arguments.delta") {
          const call = calls.get(event.item_id);
          yield {
            type: "TOOL_CALL_DELTA",
            callId: call?.callId ?? event.item_id,
            name: call?.name ?? "",
            argumentsDelta: event.delta,
          };
        } else if (event.type === "response.function_call_arguments.done") {
          const call = calls.get(event.item_id);
          yield {
            type: "TOOL_CALL",
            callId: call?.callId ?? event.item_id,
            name: names.toInternal(event.name),
            arguments: event.arguments,
          };
        } else if (event.type === "response.completed") {
          const usage = event.response.usage;
          if (usage) {
            yield {
              type: "USAGE",
              usage: {
                inputTokens: usage.input_tokens,
                outputTokens: usage.output_tokens,
                totalTokens: usage.total_tokens,
                cachedInputTokens: usage.input_tokens_details.cached_tokens,
              },
            };
          }
          yield {
            type: "DONE",
            finishReason: event.response.status ?? "completed",
            responseId: event.response.id,
            providerMetadata: { model: event.response.model },
          };
        } else if (event.type === "response.failed") {
          yield {
            type: "ERROR",
            code: "PROVIDER_UNAVAILABLE",
            message: event.response.error?.message ?? "OpenAI response failed",
            retryable: true,
          };
        } else if (event.type === "error") {
          yield {
            type: "ERROR",
            code: event.code ?? "PROTOCOL_ERROR",
            message: event.message,
            retryable: false,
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
