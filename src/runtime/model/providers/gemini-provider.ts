import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part,
} from "@google/genai";
import type {
  InternalModelEvent,
  InternalModelMessage,
  InternalModelRequest,
  ModelCapabilities,
  ModelProvider,
} from "../types.js";
import { normalizeProviderError } from "../errors.js";
import { createProviderToolNames, type ProviderToolNames } from "../tool-name.js";

export interface GeminiModelsClient {
  models: {
    generateContentStream(
      params: GenerateContentParameters,
    ): Promise<AsyncGenerator<GenerateContentResponse>>;
  };
}

export interface GeminiProviderOptions {
  apiKey?: string;
  client?: GeminiModelsClient;
}

function parseToolOutput(content: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(content);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { output: parsed };
  } catch {
    return { output: content };
  }
}

function partsForMessage(message: InternalModelMessage, names: ProviderToolNames): Part[] {
  if (message.role === "tool") {
    if (!message.toolCallId || !message.toolName) {
      throw new Error("Gemini tool message requires toolCallId and toolName");
    }
    return [
      {
        functionResponse: {
          id: message.toolCallId,
          name: names.toProvider(message.toolName),
          response: parseToolOutput(message.content),
        },
      },
    ];
  }
  const parts: Part[] = [];
  if (message.content) {
    parts.push({ text: message.content });
  }
  for (const call of message.toolCalls) {
    const args: Record<string, unknown> = (() => {
      try {
        return JSON.parse(call.arguments) as Record<string, unknown>;
      } catch {
        return { raw: call.arguments };
      }
    })();
    parts.push({
      functionCall: { id: call.callId, name: names.toProvider(call.name), args },
    });
  }
  return parts;
}

function toGeminiContents(
  messages: readonly InternalModelMessage[],
  names: ProviderToolNames,
): {
  systemInstruction: string;
  contents: Content[];
} {
  const systemInstruction = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  return {
    systemInstruction,
    contents: messages
      .filter((message) => message.role !== "system")
      .map((message): Content => ({
        role: message.role === "assistant" ? "model" : "user",
        parts: partsForMessage(message, names),
      })),
  };
}

function capabilitiesForModel(model: string): ModelCapabilities {
  const lower = model.toLowerCase();
  return {
    toolCalling: true,
    parallelToolCalling: true,
    structuredOutput: true,
    reasoning: lower.includes("2.5") || lower.includes("3") || lower.includes("thinking"),
    imageInput: true,
    resumableResponse: false,
  };
}

export class GeminiProvider implements ModelProvider {
  public readonly id = "gemini" as const;
  readonly #client: GeminiModelsClient;
  readonly #hasCredentials: boolean;

  public constructor(options: GeminiProviderOptions = {}) {
    const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
    this.#hasCredentials = options.client !== undefined || apiKey !== undefined;
    this.#client = options.client ?? new GoogleGenAI({ apiKey: apiKey ?? "missing-api-key" });
  }

  public capabilities(model: string): Promise<ModelCapabilities> {
    return Promise.resolve(capabilitiesForModel(model));
  }

  public async *stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent> {
    if (!this.#hasCredentials) {
      yield {
        type: "ERROR",
        code: "AUTHENTICATION",
        message: "GEMINI_API_KEY is not configured",
        retryable: false,
      };
      return;
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), request.timeoutMs);
    const emittedCalls = new Set<string>();
    const names = createProviderToolNames(this.id, request.tools);
    let finishReason = "STOP";
    let responseId: string | undefined;
    let usage = {
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
    };
    try {
      const converted = toGeminiContents(request.messages, names);
      const stream = await this.#client.models.generateContentStream({
        model: request.model,
        contents: converted.contents,
        config: {
          abortSignal: controller.signal,
          ...(converted.systemInstruction
            ? { systemInstruction: converted.systemInstruction }
            : {}),
          ...(request.tools.length > 0
            ? {
                tools: [
                  {
                    functionDeclarations: request.tools.map((tool) => ({
                      name: names.toProvider(tool.name),
                      description: tool.description,
                      parametersJsonSchema: tool.inputSchema,
                    })),
                  },
                ],
                toolConfig: {
                  functionCallingConfig: {
                    mode: FunctionCallingConfigMode.AUTO,
                  },
                },
              }
            : {}),
          maxOutputTokens: request.maxOutputTokens,
          ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
          ...(request.responseSchema
            ? {
                responseMimeType: "application/json",
                responseJsonSchema: request.responseSchema,
              }
            : {}),
        },
      });
      for await (const chunk of stream) {
        responseId = chunk.responseId ?? responseId;
        const text = chunk.text;
        if (text) {
          yield { type: "TEXT_DELTA", text };
        }
        for (const call of chunk.functionCalls ?? []) {
          if (!call.name) continue;
          const internalName = names.toInternal(call.name);
          const callId = call.id ?? `${internalName}:${JSON.stringify(call.args ?? {})}`;
          if (emittedCalls.has(callId)) continue;
          emittedCalls.add(callId);
          yield {
            type: "TOOL_CALL",
            callId,
            name: internalName,
            arguments: JSON.stringify(call.args ?? {}),
          };
        }
        const candidate = chunk.candidates?.[0];
        if (candidate?.finishReason) {
          finishReason = candidate.finishReason;
        }
        if (chunk.usageMetadata) {
          usage = {
            inputTokens: chunk.usageMetadata.promptTokenCount ?? 0,
            outputTokens: chunk.usageMetadata.candidatesTokenCount ?? 0,
            totalTokens: chunk.usageMetadata.totalTokenCount ?? 0,
            cachedInputTokens: chunk.usageMetadata.cachedContentTokenCount ?? 0,
          };
        }
      }
      yield { type: "USAGE", usage };
      yield {
        type: "DONE",
        finishReason,
        ...(responseId ? { responseId } : {}),
        providerMetadata: { model: request.model },
      };
    } catch (error) {
      yield normalizeProviderError(this.id, error).toEvent();
    } finally {
      clearTimeout(timeout);
    }
  }
}