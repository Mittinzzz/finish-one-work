import { ModelProviderError } from "./errors.js";
import type { InternalModelMessage, InternalModelRequest, ModelCapabilities, ModelProviderId } from "./types.js";

export interface CapabilityDecision {
  request: InternalModelRequest;
  degradations: readonly string[];
}

function textJsonInstruction(
  messages: readonly InternalModelMessage[],
  responseSchema: Record<string, unknown>,
): InternalModelMessage[] {
  const instruction: InternalModelMessage = {
    role: "system",
    content: [
      "STRUCTURED_OUTPUT_FALLBACK: 原生结构化输出不可用。",
      "只返回一个符合下列 JSON Schema 的 JSON 值，不要使用 Markdown 或附加说明。",
      JSON.stringify(responseSchema),
    ].join("\n"),
    toolCalls: [],
  };
  const [first, ...rest] = messages;
  return first?.role === "system"
    ? [first, instruction, ...rest]
    : [instruction, ...messages];
}

export class ModelCapabilityPolicy {
  public apply(
    providerId: ModelProviderId,
    capabilities: ModelCapabilities,
    request: InternalModelRequest,
  ): CapabilityDecision {
    if (request.tools.length > 0 && !capabilities.toolCalling) {
      throw new ModelProviderError(
        providerId,
        "UNSUPPORTED_CAPABILITY",
        "selected model does not support tool calling",
        false,
      );
    }
    const degradations: string[] = [];
    let safeRequest = request;
    if (request.allowParallelToolCalls && !capabilities.parallelToolCalling) {
      safeRequest = { ...safeRequest, allowParallelToolCalls: false };
      degradations.push("parallel tool calls disabled");
    }
    if (request.responseSchema && !capabilities.structuredOutput) {
      safeRequest = {
        ...safeRequest,
        messages: textJsonInstruction(safeRequest.messages, request.responseSchema),
        responseSchema: undefined,
      };
      degradations.push("structured output downgraded to validated text JSON");
    }
    return { request: safeRequest, degradations };
  }
}
