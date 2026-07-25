import OpenAI from "openai";
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionChunk,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions/completions";
import type {
  InternalModelEvent,
  InternalModelMessage,
  InternalModelRequest,
  ModelCapabilities,
  ModelProvider,
} from "../types.js";
import { normalizeProviderError } from "../errors.js";
import { createProviderToolNames, type ProviderToolNames } from "../tool-name.js";

export interface OpenAICompatibleClient {
  chat: {
    completions: {
      create(
        body: ChatCompletionCreateParamsStreaming,
        options?: { signal?: AbortSignal },
      ): PromiseLike<AsyncIterable<ChatCompletionChunk>>;
    };
  };
}

export interface OpenAICompatibleProviderOptions {
  baseURL: string;
  apiKeyEnv: string;
  apiKey?: string;
  defaultModel?: string;
  client?: OpenAICompatibleClient;
  capabilities?: Partial<ModelCapabilities>;
}

interface PendingCall {
  callId: string;
  name: string;
  arguments: string;
}

type CompatibleAssistantMessage = ChatCompletionAssistantMessageParam & {
  reasoning_content?: string;
};

interface CompatibleDelta {
  content?: string | null;
  reasoning_content?: string | null;
}

function toChatMessages(
  messages: readonly InternalModelMessage[],
  names: ProviderToolNames,
): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    if (message.role === "tool") {
      if (!message.toolCallId) {
        throw new Error("tool message requires toolCallId");
      }
      return {
        role: "tool",
        tool_call_id: message.toolCallId,
        content: message.content,
      };
    }
    if (message.role === "assistant") {
      const assistant: CompatibleAssistantMessage = {
        role: "assistant",
        content: message.content || null,
        ...(message.reasoningContent === undefined
          ? {}
          : { reasoning_content: message.reasoningContent }),
        ...(message.toolCalls.length > 0
          ? {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.callId,
                type: "function" as const,
                function: {
                  name: names.toProvider(call.name),
                  arguments: call.arguments,
                },
              })),
            }
          : {}),
      };
      return assistant;
    }
    return { role: message.role, content: message.content };
  });
}

function defaultCapabilities(model: string): ModelCapabilities {
  const lower = model.toLowerCase();
  return {
    toolCalling: true,
    parallelToolCalling: lower.includes("qwen"),
    structuredOutput: false,
    reasoning: lower.includes("reasoner") || lower.includes("r1") || lower.includes("thinking"),
    imageInput: lower.includes("vision") || lower.includes("vl"),
    resumableResponse: false,
  };
}

export class OpenAICompatibleProvider implements ModelProvider {
  public readonly id = "openai-compatible" as const;
  readonly #client: OpenAICompatibleClient;
  readonly #defaultModel: string | undefined;
  readonly #capabilities: Partial<ModelCapabilities>;
  readonly #hasCredentials: boolean;
  readonly #apiKeyEnv: string;

  public constructor(options: OpenAICompatibleProviderOptions) {
    const apiKey = options.apiKey ?? process.env[options.apiKeyEnv];
    this.#hasCredentials = options.client !== undefined || apiKey !== undefined;
    this.#apiKeyEnv = options.apiKeyEnv;
    this.#client =
      options.client ??
      new OpenAI({
        baseURL: options.baseURL,
        apiKey: apiKey ?? "missing-api-key",
      });
    this.#defaultModel = options.defaultModel;
    this.#capabilities = options.capabilities ?? {};
  }

  public capabilities(model: string): Promise<ModelCapabilities> {
    return Promise.resolve({ ...defaultCapabilities(model), ...this.#capabilities });
  }

  public async *stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent> {
    const model = request.model || this.#defaultModel;
    if (!model) {
      yield {
        type: "ERROR",
        code: "INVALID_REQUEST",
        message: "OpenAI-compatible model is required",
        retryable: false,
      };
      return;
    }
    if (!this.#hasCredentials) {
      yield {
        type: "ERROR",
        code: "AUTHENTICATION",
        message: `${this.#apiKeyEnv} is not configured`,
        retryable: false,
      };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
    const pending = new Map<number, PendingCall>();
    const names = createProviderToolNames(this.id, request.tools);
    let finishReason = "stop";
    let responseId: string | undefined;
    try {
      const stream = await this.#client.chat.completions.create(
        {
          model,
          messages: toChatMessages(request.messages, names),
          ...(request.tools.length > 0
            ? {
                tools: request.tools.map((tool) => ({
                  type: "function" as const,
                  function: {
                    name: names.toProvider(tool.name),
                    description: tool.description,
                    parameters: tool.inputSchema,
                  },
                })),
                ...(request.allowParallelToolCalls ? { parallel_tool_calls: true } : {}),
              }
            : {}),
          max_tokens: request.maxOutputTokens,
          stream: true,
          stream_options: { include_usage: true },
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        },
        { signal: controller.signal },
      );
      for await (const chunk of stream) {
        responseId = chunk.id;
        if (chunk.usage) {
          yield {
            type: "USAGE",
            usage: {
              inputTokens: chunk.usage.prompt_tokens,
              outputTokens: chunk.usage.completion_tokens,
              totalTokens: chunk.usage.total_tokens,
              cachedInputTokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
            },
          };
        }
        for (const choice of chunk.choices) {
          const delta = choice.delta as typeof choice.delta & CompatibleDelta;
          if (delta.reasoning_content) {
            yield { type: "REASONING_DELTA", text: delta.reasoning_content };
          }
          if (delta.content) {
            yield { type: "TEXT_DELTA", text: delta.content };
          }
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
          }
          for (const fragment of choice.delta.tool_calls ?? []) {
            const current = pending.get(fragment.index) ?? {
              callId: fragment.id ?? `call-${fragment.index}`,
              name: "",
              arguments: "",
            };
            if (fragment.id) current.callId = fragment.id;
            if (fragment.function?.name) current.name += fragment.function.name;
            if (fragment.function?.arguments) current.arguments += fragment.function.arguments;
            pending.set(fragment.index, current);
            yield {
              type: "TOOL_CALL_DELTA",
              callId: current.callId,
              name: current.name,
              argumentsDelta: fragment.function?.arguments ?? "",
            };
          }
        }
      }
      for (const call of [...pending.values()]) {
        yield { type: "TOOL_CALL", ...call, name: names.toInternal(call.name) };
      }
      yield {
        type: "DONE",
        finishReason,
        ...(responseId ? { responseId } : {}),
        providerMetadata: { model },
      };
    } catch (error) {
      yield normalizeProviderError(this.id, error).toEvent();
    } finally {
      clearTimeout(timeout);
    }
  }
}