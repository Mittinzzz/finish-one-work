import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { runProcess, type ProcessResult } from "./process-runner.js";

const ReadonlyCommandInputSchema = z.object({
  executable: z.enum(["node", "npm"]),
  argument: z.literal("--version"),
});

export const readonlyCommandTool: Tool<
  z.infer<typeof ReadonlyCommandInputSchema>,
  ProcessResult
> = {
  name: "shell.readonly",
  description: "仅查询 node 或 npm 版本；不接受脚本、Shell 字符串或其他参数",
  inputSchema: ReadonlyCommandInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const result = await runProcess(
      input.executable,
      [input.argument],
      context.workspacePath,
      5_000,
    );
    return {
      ok: !result.timedOut && result.exitCode === 0,
      output: result,
      summary: `${input.executable} 版本查询退出码 ${result.exitCode ?? "signal"}`,
      durationMs: Date.now() - startedAt,
      evidence: { executable: input.executable, ...result },
      sideEffects: [],
    };
  },
};
