import { z } from "zod";
import type { Tool } from "../registry/types.js";
import { denyNetworkCommand } from "./network-sandbox.js";
import { runProcess } from "./process-runner.js";
import { safeProcessEnv } from "./safe-process-env.js";

const TestCommandInputSchema = z.object({
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().max(600_000).default(120_000),
});

interface CommandOutput {
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export const testCommandTool: Tool<z.infer<typeof TestCommandInputSchema>, CommandOutput> = {
  name: "shell.test",
  description: "在拒绝网络和工作区外写入的沙箱中运行 Completion Contract 验证命令",
  inputSchema: TestCommandInputSchema,
  riskLevel: "write",
  modelCallable: false,
  async execute(input, context) {
    const startedAt = Date.now();
    const command = await denyNetworkCommand(
      "/bin/sh",
      ["-c", input.command],
      [context.workspacePath],
    );
    const processResult = await runProcess(
      command.executable,
      command.args,
      context.workspacePath,
      input.timeoutMs,
      safeProcessEnv(),
    );
    const result: CommandOutput = {
      command: input.command,
      ...processResult,
    };
    return {
      ok: !result.timedOut,
      output: result,
      summary: result.timedOut
        ? `验证命令超时：${input.command}`
        : `验证命令退出码：${result.exitCode ?? "signal"}`,
      durationMs: Date.now() - startedAt,
      evidence: { ...result },
      sideEffects: [`workspace:${context.workspacePath}:unknown`],
    };
  },
};
