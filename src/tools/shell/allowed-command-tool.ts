import { z } from "zod";
import { FinishError } from "../../shared/errors.js";
import type { Tool } from "../registry/types.js";
import { resolveReadableWorkspacePath } from "../filesystem/workspace-path.js";
import { runProcess, type ProcessResult } from "./process-runner.js";
import { safeProcessEnv } from "./safe-process-env.js";
import { denyNetworkCommand } from "./network-sandbox.js";

const AllowedCommandInputSchema = z.object({
  executable: z.literal("npm"),
  args: z.array(z.string().max(500)).max(32),
  cwd: z.string().default("."),
  timeoutMs: z.number().int().positive().max(300_000).default(120_000),
});

export class CommandPolicyError extends FinishError {
  public constructor(message: string) {
    super(message, "COMMAND_POLICY_REJECTED");
  }
}

function assertSafeArgument(value: string): void {
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) {
    throw new CommandPolicyError("command arguments cannot contain control characters");
  }
}

function validateCommand(args: readonly string[]): void {
  args.forEach(assertSafeArgument);
  const first = args[0];
  if (first === "test") return;
  const script = args[1] ?? "";
  const allowedScript = /^(?:test(?::[a-zA-Z0-9:_-]+)?|lint|typecheck|check(?::[a-zA-Z0-9:_-]+)?)$/.test(script);
  if (first !== "run" || !allowedScript) {
    throw new CommandPolicyError(
      "npm command must be `npm test` or an allowed test/lint/typecheck/check script",
    );
  }
}

export const allowedCommandTool: Tool<z.infer<typeof AllowedCommandInputSchema>, ProcessResult> = {
  name: "shell.run",
  description: "在拒绝网络的操作系统沙箱中运行受策略限制的 npm 测试、lint、typecheck 或 check 脚本；不经过系统 Shell",
  inputSchema: AllowedCommandInputSchema,
  riskLevel: "write",
  async execute(input, context) {
    const startedAt = Date.now();
    validateCommand(input.args);
    const cwd = await resolveReadableWorkspacePath(context.workspacePath, input.cwd, true);
    const command = await denyNetworkCommand(
      "/usr/bin/env",
      [input.executable, ...input.args],
      [context.workspacePath],
    );
    const result = await runProcess(
      command.executable,
      command.args,
      cwd,
      input.timeoutMs,
      safeProcessEnv(),
    );
    return {
      ok: !result.timedOut && result.exitCode === 0,
      output: result,
      summary: result.timedOut
        ? `${input.executable} 超时`
        : `${input.executable} 退出码 ${result.exitCode ?? "signal"}`,
      durationMs: Date.now() - startedAt,
      evidence: { executable: input.executable, args: input.args, ...result },
      sideEffects: [`workspace:${cwd}:unknown`],
    };
  },
};
