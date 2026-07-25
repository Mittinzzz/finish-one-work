import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { RunnableRoleId } from "../agent/roles/types.js";
import {
  CheckpointSchema,
  EvidenceSchema,
  IterationSchema,
  type Checkpoint,
  type Evidence,
  type EvidenceKind,
  type EvidenceStatus,
  type Iteration,
  type IterationStatus,
} from "../core/runtime/types.js";
import type * as schema from "./schema.js";
import { checkpoints, evidence, iterations, taskEvents } from "./schema.js";

export interface AddEvidenceInput {
  taskId: string;
  iterationId: string | null;
  criterionId: string | null;
  kind: EvidenceKind;
  status: EvidenceStatus;
  summary: string;
  details: Record<string, unknown>;
}

export class RuntimeRepository {
  public constructor(private readonly db: BetterSQLite3Database<typeof schema>) {}

  public startIteration(
    taskId: string,
    sequence: number,
    roleId: RunnableRoleId | null,
    action: string,
  ): Iteration {
    const iteration = IterationSchema.parse({
      id: randomUUID(),
      taskId,
      sequence,
      roleId,
      action,
      status: "RUNNING",
      summary: "",
      startedAt: new Date().toISOString(),
      completedAt: null,
    });
    this.db.insert(iterations).values(iteration).run();
    return iteration;
  }

  public finishIteration(
    id: string,
    status: Exclude<IterationStatus, "RUNNING">,
    summary: string,
  ): Iteration {
    this.db
      .update(iterations)
      .set({ status, summary, completedAt: new Date().toISOString() })
      .where(eq(iterations.id, id))
      .run();
    const row = this.db.select().from(iterations).where(eq(iterations.id, id)).get();
    return IterationSchema.parse(row);
  }

  public listIterations(taskId: string): readonly Iteration[] {
    return this.db
      .select()
      .from(iterations)
      .where(eq(iterations.taskId, taskId))
      .orderBy(asc(iterations.sequence))
      .all()
      .map((row) => IterationSchema.parse(row));
  }

  public addEvidence(input: AddEvidenceInput): Evidence {
    const item = EvidenceSchema.parse({
      id: randomUUID(),
      ...input,
      createdAt: new Date().toISOString(),
    });
    this.db.insert(evidence).values(item).run();
    return item;
  }

  public listEvidence(taskId: string): readonly Evidence[] {
    return this.db
      .select()
      .from(evidence)
      .where(eq(evidence.taskId, taskId))
      .orderBy(asc(evidence.createdAt))
      .all()
      .map((row) => EvidenceSchema.parse(row));
  }

  public saveCheckpoint(checkpoint: Checkpoint): Checkpoint {
    const parsed = CheckpointSchema.parse(checkpoint);
    this.db
      .insert(checkpoints)
      .values(parsed)
      .onConflictDoUpdate({
        target: checkpoints.taskId,
        set: {
          iterationCount: parsed.iterationCount,
          state: parsed.state,
          stopReason: parsed.stopReason,
          updatedAt: parsed.updatedAt,
        },
      })
      .run();
    return parsed;
  }

  public getCheckpoint(taskId: string): Checkpoint | null {
    const row = this.db.select().from(checkpoints).where(eq(checkpoints.taskId, taskId)).get();
    return row ? CheckpointSchema.parse(row) : null;
  }

  public appendEvent(taskId: string, type: string, payload: Record<string, unknown>): void {
    this.db.insert(taskEvents).values({
      id: randomUUID(),
      taskId,
      type,
      payload,
      createdAt: new Date().toISOString(),
    }).run();
  }
}
