import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { allowedCommandTool } from "../src/tools/shell/allowed-command-tool.js";
import { safeProcessEnv } from "../src/tools/shell/safe-process-env.js";
import { testCommandTool } from "../src/tools/shell/test-command-tool.js";

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "finish-shell-policy-"));
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ scripts: { test: "node -e \"process.exit(0)\"", deploy: "echo deploy" } }),
    "utf8",
  );
  return root;
}

describe("shell.run policy", () => {
  it("allows an npm test command", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([allowedCommandTool]);
    const result = await registry.execute(
      "shell.run",
      { executable: "npm", args: ["test"], cwd: ".", timeoutMs: 10_000 },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
    );
    expect(result.ok).toBe(true);
  });

  it("rejects deployment and arbitrary npm scripts", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([allowedCommandTool]);
    await expect(
      registry.execute(
        "shell.run",
        { executable: "npm", args: ["run", "deploy"], cwd: "." },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      ),
    ).rejects.toThrow("allowed test/lint/typecheck/check script");
  });

  it("removes credentials and proxy configuration from child environments", () => {
    const env = safeProcessEnv({
      PATH: "/usr/bin",
      OPENAI_API_KEY: "secret",
      INTERNAL_TOKEN: "token",
      SESSION_COOKIE: "cookie",
      HTTPS_PROXY: "http://proxy.invalid",
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.INTERNAL_TOKEN).toBeUndefined();
    expect(env.SESSION_COOKIE).toBeUndefined();
    expect(env.HTTPS_PROXY).toBe("");
    expect(env.NO_PROXY).toBe("*");
  });

  it.runIf(process.platform === "darwin")("prevents npm scripts from writing outside the workspace", async () => {
    const target = join(process.cwd(), `.finish-shell-run-probe-${randomUUID()}`);
    const root = await workspace();
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        scripts: {
          test: `node -e ${JSON.stringify(
            `require("node:fs").writeFileSync(${JSON.stringify(target)}, "escape")`,
          )}`,
        },
      }),
      "utf8",
    );
    const registry = new ToolRegistry([allowedCommandTool]);
    try {
      const result = await registry.execute(
        "shell.run",
        { executable: "npm", args: ["test"], cwd: ".", timeoutMs: 10_000 },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      );
      expect(result.ok).toBe(false);
      await expect(access(target)).rejects.toThrow();
    } finally {
      await rm(target, { force: true });
    }
  });

  it.runIf(process.platform === "darwin")("prevents Completion Contract commands from writing outside the workspace", async () => {
    const target = join(process.cwd(), `.finish-shell-test-probe-${randomUUID()}`);
    const registry = new ToolRegistry([testCommandTool]);
    const root = await workspace();
    try {
      const result = await registry.execute(
        "shell.test",
        {
          command: `node -e ${JSON.stringify(
            `require("node:fs").writeFileSync(${JSON.stringify(target)}, "escape")`,
          )}`,
          timeoutMs: 10_000,
        },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      );
      expect(result.evidence).toEqual(expect.objectContaining({ exitCode: 1 }));
      await expect(access(target)).rejects.toThrow();
    } finally {
      await rm(target, { force: true });
    }
  });

  it("rejects direct node execution at the input Schema", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([allowedCommandTool]);
    await expect(
      registry.execute(
        "shell.run",
        { executable: "node", args: ["script.js"], cwd: "." },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      ),
    ).rejects.toThrow();
  });
});
