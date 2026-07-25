import { access, mkdtemp, readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editFileTool } from "../src/tools/filesystem/edit-file-tool.js";
import { ToolRegistry } from "../src/tools/registry/tool-registry.js";
import { testCommandTool } from "../src/tools/shell/test-command-tool.js";

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "finish-tools-"));
}

describe("ToolRegistry", () => {
  it("registers tools and validates inputs before execution", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([editFileTool, testCommandTool]);
    const result = await registry.execute(
      "fs.edit",
      { path: "result.txt", content: "done" },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
    );
    expect(result.ok).toBe(true);
    await expect(readFile(join(root, "result.txt"), "utf8")).resolves.toBe("done");
    await expect(
      registry.execute(
        "fs.edit",
        { path: "" },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      ),
    ).rejects.toThrow();
  });

  it("rejects path traversal outside the workspace", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([editFileTool]);
    await expect(
      registry.execute(
        "fs.edit",
        { path: "../escape.txt", content: "unsafe" },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      ),
    ).rejects.toThrow("Tool path escapes workspace");
  });

  it("rejects writes through a symbolic link outside the workspace", async () => {
    const root = await workspace();
    const outside = await workspace();
    await symlink(outside, join(root, "linked"));
    const registry = new ToolRegistry([editFileTool]);
    await expect(
      registry.execute(
        "fs.edit",
        { path: "linked/new-directory/escape.txt", content: "unsafe" },
        { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
      ),
    ).rejects.toThrow("Tool path escapes workspace");
    await expect(access(join(outside, "new-directory"))).rejects.toThrow();
  });

  it("runs a deterministic command with structured evidence and write risk", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([testCommandTool]);
    const result = await registry.execute(
      "shell.test",
      { command: "node -e \"process.exit(0)\"", timeoutMs: 5_000 },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
    );
    expect(registry.get("shell.test").riskLevel).toBe("write");
    expect(result.ok).toBe(true);
    expect(result.evidence).toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("terminates a command after its timeout", async () => {
    const root = await workspace();
    const registry = new ToolRegistry([testCommandTool]);
    const startedAt = Date.now();
    const result = await registry.execute(
      "shell.test",
      { command: "node -e \"setTimeout(()=>{},10000)\"", timeoutMs: 100 },
      { taskId: "task-1", iterationId: "iteration-1", workspacePath: root },
    );
    expect(result.ok).toBe(false);
    expect(result.evidence).toMatchObject({ timedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
