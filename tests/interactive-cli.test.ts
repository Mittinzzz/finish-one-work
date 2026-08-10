import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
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

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "finish-interactive-"));
}

describe("interactive CLI", () => {
  it("loads local model environment without replacing an existing value", async () => {
    const home = await temporaryWorkspace();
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
    const home = await temporaryWorkspace();
    await mkdir(join(home, ".finish"));
    const envFile = join(home, ".finish", "model-keys.env");
    await writeFile(envFile, "INTERACTIVE_TEST_KEY=value\n", "utf8");
    await chmod(envFile, 0o644);
    expect(() => loadLocalModelEnvironment(home)).toThrow("权限过宽");
  });

  it("renders result and tool events as concise terminal text", () => {
    expect(
      formatAgentEvent({
        type: "TURN_STARTED",
        turn: 1,
      }),
    ).toContain("步骤 1");
    const modelFinishedEvent = {
      type: "MODEL_FINISHED" as const,
      turn: 1,
      usage: null,
      degradations: ["structured output downgraded to validated text JSON"],
    };
    expect(formatAgentEvent(modelFinishedEvent)).toBeNull();
    const seenModelDegradations = new Set<string>();
    expect(
      formatAgentEvent(modelFinishedEvent, undefined, {
        showModelDegradations: true,
        seenModelDegradations,
      }),
    ).toContain("模型降级 structured output downgraded to validated text JSON");
    expect(
      formatAgentEvent(modelFinishedEvent, undefined, {
        showModelDegradations: true,
        seenModelDegradations,
      }),
    ).toBeNull();
    const decision = formatAgentEvent({
      type: "DECISION",
      turn: 1,
      decision: {
        decision: "CALL_TOOL",
        reason: "需要先定位终端入口",
        expectedProgress: "找到负责输出的文件",
        payload: {
          name: "fs.read",
          input: { path: "src/cli/interactive.ts", content: "不应显示的内容" },
        },
        fallback: "搜索相关符号",
      },
      repaired: true,
    });
    expect(decision).toContain("原因 需要先定位终端入口");
    expect(decision).toContain("预期 找到负责输出的文件");
    expect(decision).toContain("fs.read path=src/cli/interactive.ts");
    expect(decision).toContain("决策格式已自动修复");
    expect(decision).not.toContain("不应显示的内容");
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
    const workspacePath = await temporaryWorkspace();
    const modelEnvironmentHome = await temporaryWorkspace();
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
    expect(output.value).toContain("可读写 · 写入前确认");
  });

  it("starts ordinary prompts through Orchestrator outside Git instead of pre-blocking them", async () => {
    const output = new TextOutput();
    const workspacePath = await temporaryWorkspace();
    const modelEnvironmentHome = await temporaryWorkspace();
    const previousApiKeyEnvironment = process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV;
    process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV = "FINISH_MISSING_INTERACTIVE_TEST_API_KEY";
    delete process.env.FINISH_MISSING_INTERACTIVE_TEST_API_KEY;
    try {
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
    } finally {
      if (previousApiKeyEnvironment === undefined) {
        delete process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV;
      } else {
        process.env.FINISH_OPENAI_COMPATIBLE_API_KEY_ENV = previousApiKeyEnvironment;
      }
    }
    expect(output.value).toContain(compactPath(workspacePath));
    expect(output.value).toContain("可读写 · 写入前确认");
    expect(output.value).toContain("启动多 Agent 编排");
    expect(output.value).toContain("Orchestrator 主 Agent");
    expect(output.value).not.toContain("当前目录不是 Git 仓库，无法写入");
    expect(output.value).toContain("会话已结束");
  });
});