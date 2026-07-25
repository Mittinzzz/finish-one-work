import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  chooseRole,
  formatAgentEvent,
  loadLocalModelEnvironment,
  runInteractive,
} from "../src/cli/interactive.js";
import { compactPath } from "../src/cli/terminal-ui.js";

class TextOutput extends Writable {
  public value = "";

  public override _write(
    chunk: string | Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.value += chunk.toString();
    callback();
  }
}

async function gitWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "finish-interactive-"));
}

async function initializedGitWorkspace(): Promise<string> {
  const root = await gitWorkspace();
  execFileSync("git", ["-C", root, "init", "-q"]);
  return root;
}

describe("interactive CLI", () => {
  it("loads local model environment without replacing an existing value", async () => {
    const home = await gitWorkspace();
    await mkdir(join(home, ".finish"));
    const envFile = join(home, ".finish", "model-keys.env");
    await writeFile(
      envFile,
      [
        "FINISH_GEMINI_MODEL='from-file'",
        "export FINISH_ANTHROPIC_MODEL=from-file",
        "PATH=/untrusted/path",
      ].join("\n"),
      { encoding: "utf8", mode: 0o600 },
    );
    const previousExisting = process.env.FINISH_GEMINI_MODEL;
    const previousNew = process.env.FINISH_ANTHROPIC_MODEL;
    const previousPath = process.env.PATH;
    process.env.FINISH_GEMINI_MODEL = "from-process";
    delete process.env.FINISH_ANTHROPIC_MODEL;
    try {
      expect(loadLocalModelEnvironment(home)).toBe(envFile);
      expect(process.env.FINISH_GEMINI_MODEL).toBe("from-process");
      expect(process.env.FINISH_ANTHROPIC_MODEL).toBe("from-file");
      expect(process.env.PATH).toBe(previousPath);
    } finally {
      if (previousExisting === undefined) delete process.env.FINISH_GEMINI_MODEL;
      else process.env.FINISH_GEMINI_MODEL = previousExisting;
      if (previousNew === undefined) delete process.env.FINISH_ANTHROPIC_MODEL;
      else process.env.FINISH_ANTHROPIC_MODEL = previousNew;
    }
  });

  it.runIf(process.platform !== "win32")("rejects an environment file with broad permissions", async () => {
    const home = await gitWorkspace();
    await mkdir(join(home, ".finish"));
    const envFile = join(home, ".finish", "model-keys.env");
    await writeFile(envFile, "INTERACTIVE_TEST_KEY=value\n", "utf8");
    await chmod(envFile, 0o644);
    expect(() => loadLocalModelEnvironment(home)).toThrow("权限过宽");
  });

  it("uses Explorer for analysis and Worker for changes", () => {
    expect(chooseRole("分析这个项目有哪些问题")).toBe("explorer");
    expect(chooseRole("修复第一个问题并运行测试")).toBe("worker");
    expect(chooseRole("优化界面，现在太难看了")).toBe("worker");
  });

  it("renders result and tool events as concise terminal text", () => {
    expect(
      formatAgentEvent({
        type: "TOOL_FINISHED",
        turn: 1,
        toolName: "fs.read",
        ok: true,
        observation: JSON.stringify({ summary: "读取成功" }),
        artifactId: null,
      }),
    ).toBe("  ✓ fs.read 读取成功");
    expect(
      formatAgentEvent({
        type: "RESULT",
        turn: 2,
        payload: {
          summary: "分析完成",
          evidence: ["已读取 README"],
          remainingRisks: [],
        },
      }),
    ).toContain("分析完成");
  });

  it("runs status and exit commands without a model request", async () => {
    const output = new TextOutput();
    const workspacePath = await initializedGitWorkspace();
    const modelEnvironmentHome = await gitWorkspace();
    await runInteractive({
      workspacePath,
      databasePath: ":memory:",
      providerId: "openai-compatible",
      model: "offline-test-model",
      modelEnvironmentHome,
      input: Readable.from(["/status\n", "/exit\n"]),
      output,
      logLevel: "silent",
    });
    expect(output.value).toContain("FINISH / WORKSPACE");
    expect(output.value).toContain("offline-test-model · openai-compatible");
    expect(output.value).toContain("FINISH / SESSION");
    expect(output.value).toContain(compactPath(await realpath(workspacePath)));
    expect(output.value).not.toContain(String.fromCharCode(27));
    expect(output.value).toContain("会话已结束");
  });

  it("starts in safe-chat mode outside Git and rejects write-intent prompts", async () => {
    const output = new TextOutput();
    const workspacePath = await gitWorkspace();
    const modelEnvironmentHome = await gitWorkspace();
    await runInteractive({
      workspacePath,
      databasePath: ":memory:",
      providerId: "openai-compatible",
      model: "offline-test-model",
      modelEnvironmentHome,
      input: Readable.from(["/status\n", "修复这个目录里的文件\n", "/exit\n"]),
      output,
      logLevel: "silent",
    });
    expect(output.value).toContain(compactPath(workspacePath));
    expect(output.value).toContain("安全聊天 · 本地工具关闭");
    expect(output.value).toContain("当前目录不是 Git 仓库，无法写入");
    expect(output.value).toContain("会话已结束");
  });

  it("asks for confirmation before a write-intent prompt", async () => {
    const input = new PassThrough();
    const output = new TextOutput();
    const workspacePath = await initializedGitWorkspace();
    const modelEnvironmentHome = await gitWorkspace();
    const running = runInteractive({
      workspacePath,
      databasePath: ":memory:",
      providerId: "openai-compatible",
      model: "offline-test-model",
      modelEnvironmentHome,
      input,
      output,
      logLevel: "silent",
    });
    input.write("修复第一个问题\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.write("n\n");
    await new Promise((resolve) => setTimeout(resolve, 10));
    input.end("/exit\n");
    await running;
    expect(output.value).toContain("可能修改文件并运行检查");
    expect(output.value).toContain("已取消本轮写操作");
  });
});
