import { describe, expect, it } from "vitest";
import { TaskService } from "../src/core/task/task-service.js";
import { openDatabase } from "../src/storage/database.js";
import { TaskRepository } from "../src/storage/task-repository.js";

function createTestServices(): {
  service: TaskService;
  repository: TaskRepository;
  close(): void;
} {
  const database = openDatabase({ databasePath: ":memory:" });
  const repository = new TaskRepository(database.db);
  return {
    service: new TaskService(repository),
    repository,
    close: () => database.close(),
  };
}

describe("TaskRepository integration", () => {
  it("creates and queries a task through SQLite", () => {
    const test = createTestServices();
    try {
      const created = test.service.create({
        title: "修复测试",
        objective: "让 auth 测试通过",
        workspacePath: process.cwd(),
        completionContract: {
          objective: "让 auth 测试通过",
          successCriteria: [
            {
              id: "criterion-1",
              description: "auth 测试通过",
              verification: {
                type: "command",
                command: "npm test -- auth",
              },
            },
          ],
          constraints: ["不改变公开 API"],
          acceptanceSource: "USER",
        },
      });

      expect(test.service.get(created.id)).toEqual(created);
      expect(test.service.list()).toEqual([created]);
      expect(test.repository.listEvents(created.id)).toMatchObject([
        { taskId: created.id, type: "TASK_CREATED", payload: { status: "DRAFT" } },
      ]);
    } finally {
      test.close();
    }
  });

  it("persists legal state changes and rejects illegal changes", () => {
    const test = createTestServices();
    try {
      const created = test.service.create({
        title: "任务",
        objective: "目标",
        workspacePath: process.cwd(),
        completionContract: {
          objective: "目标",
          successCriteria: [
            {
              id: "criterion-1",
              description: "命令通过",
              verification: { type: "command", command: "true" },
            },
          ],
        },
      });
      expect(test.service.transition(created.id, "READY").status).toBe("READY");
      expect(() => test.service.transition(created.id, "COMPLETED")).toThrow(
        "Illegal task state transition: READY -> COMPLETED",
      );
      expect(test.repository.listEvents(created.id).map((event) => event.type)).toEqual([
        "TASK_CREATED",
        "TASK_STATUS_CHANGED",
      ]);
    } finally {
      test.close();
    }
  });
});
