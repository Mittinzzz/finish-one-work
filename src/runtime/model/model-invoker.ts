import { ModelCapabilityPolicy } from "./capability-policy.js";
import { ModelProviderError, type ModelErrorCode } from "./errors.js";
import type { ModelProviderRegistry } from "./provider-registry.js";
import {
  InternalModelEventSchema,
  InternalModelRequestSchema,
  ModelCapabilitiesSchema,
  type InternalModelEvent,
  type InternalModelRequest,
  type InternalModelUsage,
  type InternalToolCall,
  type ModelProviderId,
} from "./types.js";

export interface ModelInvocationResult {
  text: string;
  reasoningContent: string;
  toolCalls: readonly InternalToolCall[];
  usage: InternalModelUsage | null;
  finishReason: string;
  responseId: string | null;
  events: readonly InternalModelEvent[];
  degradations: readonly string[];
}

const MODEL_ERROR_CODES = new Set<ModelErrorCode>([
  "AUTHENTICATION",
  "RATE_LIMIT",
  "TIMEOUT",
  "CONTEXT_LENGTH",
  "INVALID_REQUEST",
  "UNSUPPORTED_CAPABILITY",
  "PROVIDER_UNAVAILABLE",
  "PROTOCOL_ERROR",
  "UNKNOWN",
]);

function modelErrorCode(code: string): ModelErrorCode {
  return MODEL_ERROR_CODES.has(code as ModelErrorCode)
    ? (code as ModelErrorCode)
    : "PROTOCOL_ERROR";
}

export class ModelInvoker {
  public constructor(
    private readonly providers: ModelProviderRegistry,
    private readonly capabilities = new ModelCapabilityPolicy(),
  ) {}

  public async invoke(
    providerId: ModelProviderId,
    input: InternalModelRequest,
  ): Promise<ModelInvocationResult> {
    const provider = this.providers.get(providerId);
    const request = InternalModelRequestSchema.parse(input);
    const capability = ModelCapabilitiesSchema.parse(
      await provider.capabilities(request.model),
    );
    const decision = this.capabilities.apply(providerId, capability, request);
    let text = "";
    let reasoningContent = "";
    const toolCalls: InternalToolCall[] = [];
    let usage: InternalModelUsage | null = null;
    let finishReason = "unknown";
    let responseId: string | null = null;
    let completed = false;
    const events: InternalModelEvent[] = [];
    for await (const rawEvent of provider.stream(decision.request)) {
      const event = InternalModelEventSchema.parse(rawEvent);
      events.push(event);
      if (event.type === "TEXT_DELTA") {
        text += event.text;
      } else if (event.type === "REASONING_DELTA") {
        reasoningContent += event.text;
      } else if (event.type === "TOOL_CALL") {
        toolCalls.push({
          callId: event.callId,
          name: event.name,
          arguments: event.arguments,
        });
      } else if (event.type === "USAGE") {
        usage = event.usage;
      } else if (event.type === "DONE") {
        completed = true;
        finishReason = event.finishReason;
        responseId = event.responseId ?? null;
      } else if (event.type === "ERROR") {
        throw new ModelProviderError(
          providerId,
          modelErrorCode(event.code),
          event.message,
          event.retryable,
          event.status,
        );
      }
    }
    if (!completed) {
      throw new ModelProviderError(
        providerId,
        "PROTOCOL_ERROR",
        "model stream ended without a DONE event",
        false,
      );
    }
    return {
      text,
      reasoningContent,
      toolCalls,
      usage,
      finishReason,
      responseId,
      events,
      degradations: decision.degradations,
    };
  }
}
