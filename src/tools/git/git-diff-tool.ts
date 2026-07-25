import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { runProcess, type ProcessResult } from "../shell/process-runner.js";

const GitDiffInputSchema = z.object({
  staged: z.boolean().default(false),
  path: z.string().min(1).optional(),
});

export const gitDiffTool: Tool<z.infer<typeof GitDiffInputSchema>, ProcessResult> = {
  name: "git.diff",
  description: "查询工作区或暂存区 diff，可选限制到一个工作区相对路径",
  inputSchema: GitDiffInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const args = ["diff", ...(input.staged ? ["--cached"] : []), "--no-ext-diff"];
    if (input.path) args.push("--", input.path);
    const result = await runProcess("git", args, context.workspacePath, 10_000);
    return {
      ok: result.exitCode === 0,
      output: result,
      summary: `git diff 退出码 ${result.exitCode ?? "signal"}`,
      durationMs: Date.now() - startedAt,
      evidence: { args, ...result },
      sideEffects: [],
    };
  },
};
