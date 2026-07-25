import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
import type { TaskRepository } from "../../storage/task-repository.js";
import { CompletionContractSchema } from "./completion-contract.js";
import { assertTaskTransition } from "./state-machine.js";
import type { Task, TaskStatus } from "./types.js";

export const CreateTaskInputSchema = z.object({
  title: z.string().min(1),
  objective: z.string().min(1),
  workspacePath: z.string().min(1),
  completionContract: CompletionContractSchema,
});

export type CreateTaskInput = z.input<typeof CreateTaskInputSchema>;

export class TaskService {
  public constructor(private readonly repository: TaskRepository) {}

  public create(input: CreateTaskInput): Task {
    const parsed = CreateTaskInputSchema.parse(input);
    const now = new Date().toISOString();
    return this.repository.create({
      id: randomUUID(),
      title: parsed.title,
      objective: parsed.objective,
      status: "DRAFT",
      workspacePath: resolve(parsed.workspacePath),
      completionContract: parsed.completionContract,
      currentPlan: [],
      iterationCount: 0,
      progressScore: 0,
      createdAt: now,
      updatedAt: now,
    });
  }

  public get(id: string): Task {
    return this.repository.requireById(id);
  }

  public list(): readonly Task[] {
    return this.repository.list();
  }

  public events(id: string): ReturnType<TaskRepository["listEvents"]> {
    this.repository.requireById(id);
    return this.repository.listEvents(id);
  }

  public recordIteration(id: string, progressScore: number): Task {
    return this.repository.recordIteration(id, progressScore, new Date().toISOString());
  }

  public transition(id: string, to: TaskStatus): Task {
    const task = this.repository.requireById(id);
    assertTaskTransition(task.status, to);
    return this.repository.updateStatus(id, to, new Date().toISOString());
  }
}
