import { z } from "zod";

export const ModelProviderIdSchema = z.enum([
  "openai",
  "anthropic",
  "gemini",
  "openai-compatible",
]);

export const ModelCapabilitiesSchema = z.object({
  toolCalling: z.boolean(),
  parallelToolCalling: z.boolean(),
  structuredOutput: z.boolean(),
  reasoning: z.boolean(),
  imageInput: z.boolean(),
  resumableResponse: z.boolean(),
  maxContextTokens: z.number().int().positive().optional(),
});

export const InternalToolCallSchema = z.object({
  callId: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
});

export const InternalModelMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string(),
  reasoningContent: z.string().optional(),
  toolCallId: z.string().min(1).optional(),
  toolName: z.string().min(1).optional(),
  toolCalls: z.array(InternalToolCallSchema).default([]),
});

export const InternalToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  inputSchema: z.record(z.string(), z.unknown()),
});

export const InternalModelRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(InternalModelMessageSchema).min(1),
  tools: z.array(InternalToolDefinitionSchema).default([]),
  responseSchema: z.record(z.string(), z.unknown()).optional(),
  maxOutputTokens: z.number().int().positive().default(2_048),
  temperature: z.number().min(0).max(2).optional(),
  timeoutMs: z.number().int().positive().max(600_000).default(120_000),
  allowParallelToolCalls: z.boolean().default(false),
  metadata: z.record(z.string(), z.string()).default({}),
});

export const InternalModelUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
});

export const InternalModelEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("TEXT_DELTA"), text: z.string() }),
  z.object({ type: z.literal("REASONING_DELTA"), text: z.string() }),
  z.object({
    type: z.literal("TOOL_CALL_DELTA"),
    callId: z.string().min(1),
    name: z.string(),
    argumentsDelta: z.string(),
  }),
  z.object({
    type: z.literal("TOOL_CALL"),
    callId: z.string().min(1),
    name: z.string().min(1),
    arguments: z.string(),
  }),
  z.object({ type: z.literal("USAGE"), usage: InternalModelUsageSchema }),
  z.object({
    type: z.literal("DONE"),
    finishReason: z.string().min(1),
    responseId: z.string().min(1).optional(),
    providerMetadata: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    type: z.literal("ERROR"),
    code: z.string().min(1),
    message: z.string().min(1),
    retryable: z.boolean(),
    status: z.number().int().optional(),
  }),
]);

export type ModelProviderId = z.infer<typeof ModelProviderIdSchema>;
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
export type InternalToolCall = z.infer<typeof InternalToolCallSchema>;
export type InternalModelMessage = z.infer<typeof InternalModelMessageSchema>;
export type InternalToolDefinition = z.infer<typeof InternalToolDefinitionSchema>;
export type InternalModelRequest = z.infer<typeof InternalModelRequestSchema>;
export type InternalModelUsage = z.infer<typeof InternalModelUsageSchema>;
export type InternalModelEvent = z.infer<typeof InternalModelEventSchema>;

export interface ModelProvider {
  readonly id: ModelProviderId;
  capabilities(model: string): Promise<ModelCapabilities>;
  stream(request: InternalModelRequest): AsyncIterable<InternalModelEvent>;
  countTokens?(request: InternalModelRequest): Promise<number>;
}