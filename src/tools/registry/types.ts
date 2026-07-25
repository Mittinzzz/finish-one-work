import type { z } from "zod";

export type ToolRiskLevel = "read" | "write" | "external" | "destructive";

export interface ToolContext {
  taskId: string;
  iterationId: string;
  workspacePath: string;
}

export interface ToolResult<T = unknown> {
  ok: boolean;
  output: T;
  summary: string;
  durationMs: number;
  evidence: Record<string, unknown>;
  sideEffects: readonly string[];
}

export interface Tool<TInput = unknown, TOutput = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<TInput>;
  riskLevel: ToolRiskLevel;
  modelCallable?: boolean;
  execute(input: TInput, context: ToolContext): Promise<ToolResult<TOutput>>;
}
