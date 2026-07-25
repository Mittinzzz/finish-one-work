import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { runProcess, type ProcessResult } from "../shell/process-runner.js";

const GitStatusInputSchema = z.object({
  includeBranch: z.boolean().default(true),
});

export const gitStatusTool: Tool<z.infer<typeof GitStatusInputSchema>, ProcessResult> = {
  name: "git.status",
  description: "查询当前 Git 工作区 porcelain 状态，不修改仓库",
  inputSchema: GitStatusInputSchema,
  riskLevel: "read",
  async execute(input, context) {
    const startedAt = Date.now();
    const args = ["status", "--porcelain=v1", ...(input.includeBranch ? ["--branch"] : [])];
    const result = await runProcess("git", args, context.workspacePath, 10_000);
    return {
      ok: result.exitCode === 0,
      output: result,
      summary: `git status 退出码 ${result.exitCode ?? "signal"}`,
      durationMs: Date.now() - startedAt,
      evidence: { args, ...result },
      sideEffects: [],
    };
  },
};
