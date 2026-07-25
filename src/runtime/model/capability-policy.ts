import { ModelProviderError } from "./errors.js";
import type { InternalModelRequest, ModelCapabilities, ModelProviderId } from "./types.js";

export interface CapabilityDecision {
  request: InternalModelRequest;
  degradations: readonly string[];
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
      safeRequest = { ...safeRequest, responseSchema: undefined };
      degradations.push("structured output downgraded to validated text JSON");
    }
    return { request: safeRequest, degradations };
  }
}
