import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { Task, TaskStatus } from "../core/task/types.js";
import { TaskSchema } from "../core/task/types.js";
import { NotFoundError } from "../shared/errors.js";
import type * as schema from "./schema.js";
import { taskEvents, tasks } from "./schema.js";

export class TaskRepository {
  public constructor(private readonly db: BetterSQLite3Database<typeof schema>) {}

  public create(task: Task): Task {
    const parsed = TaskSchema.parse(task);
    this.db.transaction((transaction) => {
      transaction.insert(tasks).values({
        ...parsed,
        progressScore: Math.round(parsed.progressScore * 10_000),
      }).run();
      transaction.insert(taskEvents).values({
        id: randomUUID(),
        taskId: parsed.id,
        type: "TASK_CREATED",
        payload: { status: parsed.status },
        createdAt: parsed.createdAt,
      }).run();
    });
    return parsed;
  }

  public getById(id: string): Task | null {
    const row = this.db.select().from(tasks).where(eq(tasks.id, id)).get();
    if (!row) {
      return null;
    }
    return TaskSchema.parse({
      ...row,
      progressScore: row.progressScore / 10_000,
    });
  }

  public requireById(id: string): Task {
    const task = this.getById(id);
    if (!task) {
      throw new NotFoundError("Task", id);
    }
    return task;
  }

  public list(): readonly Task[] {
    return this.db
      .select()
      .from(tasks)
      .orderBy(desc(tasks.createdAt))
      .all()
      .map((row) =>
        TaskSchema.parse({ ...row, progressScore: row.progressScore / 10_000 }),
      );
  }

  public updateStatus(id: string, status: TaskStatus, updatedAt: string): Task {
    this.db.transaction((transaction) => {
      transaction.update(tasks).set({ status, updatedAt }).where(eq(tasks.id, id)).run();
      transaction.insert(taskEvents).values({
        id: randomUUID(),
        taskId: id,
        type: "TASK_STATUS_CHANGED",
        payload: { status },
        createdAt: updatedAt,
      }).run();
    });
    return this.requireById(id);
  }

  public recordIteration(id: string, progressScore: number, updatedAt: string): Task {
    const task = this.requireById(id);
    this.db
      .update(tasks)
      .set({
        iterationCount: task.iterationCount + 1,
        progressScore: Math.round(progressScore * 10_000),
        updatedAt,
      })
      .where(eq(tasks.id, id))
      .run();
    return this.requireById(id);
  }

  public listEvents(taskId: string): readonly schema.TaskEventRow[] {
    return this.db
      .select()
      .from(taskEvents)
      .where(eq(taskEvents.taskId, taskId))
      .orderBy(taskEvents.createdAt)
      .all();
  }
}
