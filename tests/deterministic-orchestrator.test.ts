import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAppContext, type AppContext } from "../src/app/context.js";
import type { AppConfig } from "../src/config/config.js";

const contexts: AppContext[] = [];

afterEach(() => {
  while (contexts.length > 0) {
    contexts.pop()?.close();
  }
});

async function createWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "finish-m1-"));
}

function openContext(workspacePath: string, databasePath = ":memory:"): AppContext {
  const config: AppConfig = {
    workspacePath,
    dataDirectory: join(workspacePath, ".finish"),
    databasePath,
    logLevel: "silent",
  };
  const context = createAppContext(config);
  contexts.push(context);
  return context;
}

function createTask(
  context: AppContext,
  workspacePath: string,
  command: string,
  maxIterations = 8,
) {
  return context.tasks.create({
    title: "M1 确定性任务",
    objective: "写文件并用命令验证",
    workspacePath,
    completionContract: {
      objective: "写文件并用命令验证",
      successCriteria: [
        {
          id: "criterion-1",
          description: "result.txt 内容正确",
          verification: { type: "command", command, expectedExitCode: 0 },
        },
      ],
      budgets: {
        maxIterations,
        maxTurnsPerRun: 30,
        maxModelCalls: 50,
        maxWallTimeMinutes: 45,
        maxCostUsd: null,
        costWarningUsd: 5,
      },
      acceptanceSource: "USER",
    },
  });
}

describe("DeterministicOrchestrator", () => {
  it("executes write file, command verification and completion", async () => {
    const root = await createWorkspace();
    const context = openContext(root);
    const task = createTask(
      context,
      root,
      "node -e \"const fs=require('fs');process.exit(fs.readFileSync('result.txt','utf8')==='done'?0:1)\"",
    );

    const result = await context.orchestrator.run({
      taskId: task.id,
      action: { path: "result.txt", content: "done" },
    });

    expect(result.task.status).toBe("COMPLETED");
    expect(result.iterationsExecuted).toBe(2);
    await expect(readFile(join(root, "result.txt"), "utf8")).resolves.toBe("done");
    expect(context.runtime.listIterations(task.id).map((item) => item.action)).toEqual([
      "WRITE_FILE",
      "VERIFY",
    ]);
    expect(context.runtime.listEvidence(task.id).map((item) => item.status)).toEqual([
      "PASSED",
      "PASSED",
    ]);
    expect(context.tasks.events(task.id).map((event) => event.type)).toContain("TASK_COMPLETED");
  });

  it("continues after failed verification and stops with a checkpoint at the limit", async () => {
    const root = await createWorkspace();
    const context = openContext(root);
    const task = createTask(context, root, "node -e \"process.exit(1)\"", 2);

    const result = await context.orchestrator.run({ taskId: task.id });

    expect(result.task.status).toBe("BLOCKED");
    expect(result.stopReason).toBe("MAX_ITERATIONS");
    expect(result.iterationsExecuted).toBe(2);
    expect(context.runtime.listEvidence(task.id)).toHaveLength(2);
    expect(context.runtime.listEvidence(task.id).every((item) => item.status === "FAILED")).toBe(true);
    expect(context.runtime.getCheckpoint(task.id)).toMatchObject({
      iterationCount: 2,
      stopReason: "MAX_ITERATIONS",
    });
    expect(context.tasks.get(task.id).status).not.toBe("COMPLETED");
  });

  it("records verifier execution errors as inconclusive and stops safely", async () => {
    const root = await createWorkspace();
    const missingWorkspace = join(root, "missing-workspace");
    const context = openContext(root);
    const task = createTask(context, missingWorkspace, "node -e \"process.exit(0)\"", 1);

    const result = await context.orchestrator.run({ taskId: task.id });

    expect(result.task.status).toBe("BLOCKED");
    expect(result.stopReason).toBe("MAX_ITERATIONS");
    expect(context.runtime.listEvidence(task.id)).toMatchObject([
      { status: "INCONCLUSIVE", kind: "COMMAND" },
    ]);
  });

  it("does not auto-resume a task that is waiting for the user", async () => {
    const root = await createWorkspace();
    const context = openContext(root);
    const task = createTask(context, root, "node -e \"process.exit(0)\"");
    context.tasks.transition(task.id, "READY");
    context.tasks.transition(task.id, "RUNNING");
    context.tasks.transition(task.id, "WAITING_USER");

    const result = await context.orchestrator.run({ taskId: task.id });

    expect(result.task.status).toBe("WAITING_USER");
    expect(result.stopReason).toBe("TASK_WAITING_USER");
    expect(result.iterationsExecuted).toBe(0);
  });

  it("reads task, iterations, evidence and events after reopening the database", async () => {
    const root = await createWorkspace();
    const databasePath = join(root, ".finish", "finish.db");
    const first = openContext(root, databasePath);
    const task = createTask(first, root, "node -e \"process.exit(0)\"");
    await first.orchestrator.run({ taskId: task.id });
    first.close();
    contexts.splice(contexts.indexOf(first), 1);

    const reopened = openContext(root, databasePath);
    expect(reopened.tasks.get(task.id).status).toBe("COMPLETED");
    expect(reopened.runtime.listIterations(task.id)).toHaveLength(1);
    expect(reopened.runtime.listEvidence(task.id)).toHaveLength(1);
    expect(reopened.tasks.events(task.id).length).toBeGreaterThan(0);
  });
});
