import { randomUUID } from "node:crypto";
import { z } from "zod";
import { FinishError } from "../../shared/errors.js";
import type {
  InternalModelMessage,
  InternalToolCall,
  InternalToolDefinition,
  ModelProviderId,
} from "../model/types.js";
import type { ModelInvoker, ModelInvocationResult } from "../model/model-invoker.js";
import { createProviderToolNames } from "../model/tool-name.js";
import { TurnDecisionSchema, type TurnDecision } from "./types.js";

export class InvalidTurnDecisionError extends FinishError {
  public constructor(
    message: string,
    public readonly attempts: number,
    options?: ErrorOptions,
  ) {
    super(message, "INVALID_TURN_DECISION", options);
  }
}

export class DecisionInvocationError extends FinishError {
  public constructor(
    message: string,
    public readonly attempts: number,
    options?: ErrorOptions,
  ) {
    super(message, "MODEL_INVOCATION_FAILED", options);
  }
}

export interface DecisionRequest {
  providerId: ModelProviderId;
  model: string;
  messages: readonly InternalModelMessage[];
  tools: readonly InternalToolDefinition[];
  maxOutputTokens?: number;
  allowRepair?: boolean;
}

export interface DecisionResult {
  decision: TurnDecision;
  repaired: boolean;
  invocation: ModelInvocationResult;
  messages: readonly InternalModelMessage[];
  toolCall: InternalToolCall | null;
}

const TURN_DECISION_JSON_SCHEMA = z.toJSONSchema(TurnDecisionSchema, {
  target: "draft-7",
  unrepresentable: "any",
});

function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced?.[1] ?? trimmed;
  return JSON.parse(candidate);
}

function parseNativeToolCall(invocation: ModelInvocationResult): {
  decision: TurnDecision;
  toolCall: InternalToolCall;
} | null {
  if (invocation.toolCalls.length === 0) return null;
  if (invocation.toolCalls.length > 1) {
    throw new InvalidTurnDecisionError(
      "parallel native tool calls are not allowed because each Turn must contain one action",
      1,
    );
  }
  const call = invocation.toolCalls[0];
  if (!call) return null;
  const input: unknown = JSON.parse(call.arguments);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new InvalidTurnDecisionError(
      "native tool call arguments must be a JSON object",
      1,
    );
  }
  return {
    decision: TurnDecisionSchema.parse({
      decision: "CALL_TOOL",
      reason: `模型请求调用 ${call.name}`,
      expectedProgress: `获取 ${call.name} 的可观察结果`,
      payload: { name: call.name, input },
      fallback: "工具失败时根据结构化错误停止或重规划",
    }),
    toolCall: call,
  };
}

function repairMessage(error: unknown): InternalModelMessage {
  const details = error instanceof Error ? error.message : String(error);
  return {
    role: "user",
    content: [
      "FORMAT_REPAIR_ONLY: 上一个输出不符合 TurnDecision JSON Schema。",
      "只修复 JSON 格式和缺失字段，不得改变目标、工具权限、预算或扩大动作范围。",
      `校验错误：${details}`,
      "仅返回一个 JSON 对象，不要使用 Markdown。",
    ].join("\n"),
    toolCalls: [],
  };
}

function failedInvocationMessage(invocation: ModelInvocationResult): InternalModelMessage {
  const content = invocation.toolCalls.length > 0
    ? JSON.stringify({
        text: invocation.text,
        invalidToolCalls: invocation.toolCalls,
      })
    : invocation.text;
  return {
    role: "assistant",
    content: content || "(empty model response)",
    toolCalls: [],
  };
}

export class StructuredDecisionEngine {
  public constructor(private readonly model: ModelInvoker) {}

  public async decide(request: DecisionRequest): Promise<DecisionResult> {
    let messages = [...request.messages];
    let lastError: unknown = null;
    const maxAttempts = request.allowRepair === false ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let invocation: ModelInvocationResult;
      try {
        invocation = await this.model.invoke(request.providerId, {
          model: request.model,
          messages,
          tools: [...request.tools],
          responseSchema: TURN_DECISION_JSON_SCHEMA,
          maxOutputTokens: request.maxOutputTokens ?? 2_048,
          temperature: 0,
          timeoutMs: 120_000,
          allowParallelToolCalls: false,
          metadata: {},
        });
      } catch (error) {
        if (attempt === 0) throw error;
        throw new DecisionInvocationError(
          error instanceof Error ? error.message : String(error),
          attempt + 1,
          { cause: error },
        );
      }
      try {
        const native = parseNativeToolCall(invocation);
        if (native) {
          return {
            decision: native.decision,
            repaired: attempt === 1,
            invocation,
            messages,
            toolCall: native.toolCall,
          };
        }
        const parsed = extractJson(invocation.text);
        const parsedDecision = TurnDecisionSchema.parse(parsed);
        const decision: TurnDecision = parsedDecision.decision === "CALL_TOOL"
          ? {
              ...parsedDecision,
              payload: {
                ...parsedDecision.payload,
                name: createProviderToolNames(
                  request.providerId,
                  request.tools,
                ).toInternal(parsedDecision.payload.name),
              },
            }
          : parsedDecision;
        const toolCall =
          decision.decision === "CALL_TOOL"
            ? {
                callId: randomUUID(),
                name: decision.payload.name,
                arguments: JSON.stringify(decision.payload.input),
              }
            : null;
        return {
          decision,
          repaired: attempt === 1,
          invocation,
          messages,
          toolCall,
        };
      } catch (error) {
        lastError = error;
        if (attempt === 0 && maxAttempts > 1) {
          messages = [
            ...messages,
            failedInvocationMessage(invocation),
            repairMessage(error),
          ];
        }
      }
    }
    throw new InvalidTurnDecisionError(
      maxAttempts > 1
        ? "model returned invalid TurnDecision after one format repair"
        : "model returned invalid TurnDecision and repair budget is unavailable",
      maxAttempts,
      { cause: lastError },
    );
  }
}