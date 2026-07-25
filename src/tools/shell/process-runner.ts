import { spawn } from "node:child_process";

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

const OUTPUT_LIMIT = 32_768;

function appendLimited(current: string, chunk: Buffer): string {
  if (current.length >= OUTPUT_LIMIT) return current;
  return `${current}${chunk.toString("utf8")}`.slice(0, OUTPUT_LIMIT);
}

export async function runProcess(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProcessResult> {
  return new Promise((resolveResult, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(executable, [...args], {
      cwd,
      shell: false,
      detached: useProcessGroup,
      env,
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
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
      forceKillTimer = setTimeout(() => terminate("SIGKILL"), 1_000);
    }, timeoutMs);
    const clearTimers = (): void => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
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
      resolveResult({ exitCode, signal, timedOut, stdout, stderr });
    });
  });
}
