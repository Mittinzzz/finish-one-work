import { spawn } from "node:child_process";
import { z } from "zod";
import type { Tool } from "../registry/types.js";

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

const OUTPUT_LIMIT = 16_384;

function appendLimited(current: string, chunk: Buffer): string {
  if (current.length >= OUTPUT_LIMIT) {
    return current;
  }
  return `${current}${chunk.toString("utf8")}`.slice(0, OUTPUT_LIMIT);
}

export const testCommandTool: Tool<z.infer<typeof TestCommandInputSchema>, CommandOutput> = {
  name: "shell.test",
  description: "在任务工作区运行用户 Completion Contract 中的验证命令",
  inputSchema: TestCommandInputSchema,
  riskLevel: "write",
  async execute(input, context) {
    const startedAt = Date.now();
    const result = await new Promise<CommandOutput>((resolveResult, reject) => {
      const useProcessGroup = process.platform !== "win32";
      const child = spawn(input.command, {
        cwd: context.workspacePath,
        shell: true,
        detached: useProcessGroup,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let forceKillTimer: NodeJS.Timeout | null = null;
      const terminate = (signal: NodeJS.Signals): void => {
        if (useProcessGroup && child.pid) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            child.kill(signal);
            return;
          }
        }
        child.kill(signal);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        terminate("SIGTERM");
        forceKillTimer = setTimeout(() => terminate("SIGKILL"), 1_000);
      }, input.timeoutMs);
      const clearTimers = (): void => {
        clearTimeout(timer);
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = appendLimited(stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = appendLimited(stderr, chunk);
      });
      child.once("error", (error) => {
        clearTimers();
        reject(error);
      });
      child.once("close", (exitCode, signal) => {
        clearTimers();
        resolveResult({
          command: input.command,
          exitCode,
          signal,
          timedOut,
          stdout,
          stderr,
        });
      });
    });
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
