import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { z } from "zod";
import { InternalModelMessageSchema } from "../runtime/model/types.js";
import { RunnableRoleIdSchema } from "../agent/roles/types.js";
import type * as schema from "./schema.js";
import { runCheckpoints, runSessions, sideEffects, userRequests } from "./schema.js";
import { reactCheckpoints } from "./schema.js";

export const UserRequestStatusSchema = z.enum(["OPEN", "ANSWERED"]);
export type UserRequestStatus = z.infer<typeof UserRequestStatusSchema>;

export const UserRequestSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  instanceId: z.string().min(1),
  requestType: z.enum(["CLARIFICATION", "APPROVAL", "CHOICE", "CREDENTIAL", "MANUAL_STEP"]),
  question: z.string().min(1),
  options: z.array(z.string()).default([]),
  defaultSuggestion: z.string().default(""),
  answer: z.string().nullable(),
  status: UserRequestStatusSchema,
  createdAt: z.iso.datetime(),
  answeredAt: z.iso.datetime().nullable(),
});
export type UserRequest = z.infer<typeof UserRequestSchema>;

export const SideEffectRecordSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  instanceId: z.string().min(1),
  toolName: z.string().min(1),
  idempotencyKey: z.string().min(1),
  riskLevel: z.enum(["read", "write", "external", "destructive"]),
  summary: z.string().min(1),
  executedAt: z.iso.datetime(),
});
export type SideEffectRecord = z.infer<typeof SideEffectRecordSchema>;

export const RunSessionSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  rootInstanceId: z.string().min(1),
  startedAt: z.iso.datetime(),
  endedAt: z.iso.datetime().nullable(),
  endReason: z.string().nullable(),
});
export type RunSession = z.infer<typeof RunSessionSchema>;

export interface PersistedReActCheckpoint {
  instanceId: string;
  taskId: string;
  roleId: string;
  turn: number;
  modelCalls: number;
  toolCalls: number;
  messages: ReturnType<typeof InternalModelMessageSchema.parse>[];
  updatedAt: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

/** M4 暂停/恢复的统一持久化层：ReAct Checkpoint、用户请求、副作用账本与 Run 会话。 */
export class ResumeRepository {
  public constructor(private readonly db: BetterSQLite3Database<typeof schema>) {}

  // ---- ReAct Checkpoint ----

  public saveReactCheckpoint(checkpoint: PersistedReActCheckpoint): void {
    this.db
      .insert(reactCheckpoints)
      .values({
        instanceId: checkpoint.instanceId,
        taskId: checkpoint.taskId,
        roleId: checkpoint.roleId,
        turn: checkpoint.turn,
        modelCalls: checkpoint.modelCalls,
        toolCalls: checkpoint.toolCalls,
        messages: checkpoint.messages,
        updatedAt: nowIso(),
      })
      .onConflictDoUpdate({
        target: reactCheckpoints.instanceId,
        set: {
          taskId: checkpoint.taskId,
          roleId: checkpoint.roleId,
          turn: checkpoint.turn,
          modelCalls: checkpoint.modelCalls,
          toolCalls: checkpoint.toolCalls,
          messages: checkpoint.messages,
          updatedAt: nowIso(),
        },
      })
      .run();
  }

  public getReactCheckpoint(instanceId: string): PersistedReActCheckpoint | null {
    const row = this.db
      .select()
      .from(reactCheckpoints)
      .where(eq(reactCheckpoints.instanceId, instanceId))
      .get();
    if (!row) return null;
    return {
      instanceId: row.instanceId,
      taskId: row.taskId,
      roleId: row.roleId,
      turn: row.turn,
      modelCalls: row.modelCalls,
      toolCalls: row.toolCalls,
      messages: InternalModelMessageSchema.array().parse(row.messages),
      updatedAt: row.updatedAt,
    };
  }

  // ---- 用户请求队列 ----

  public openUserRequest(input: {
    taskId: string;
    instanceId: string;
    requestType: UserRequest["requestType"];
    question: string;
    options?: readonly string[];
    defaultSuggestion?: string;
  }): UserRequest {
    const request = UserRequestSchema.parse({
      id: randomUUID(),
      taskId: input.taskId,
      instanceId: input.instanceId,
      requestType: input.requestType,
      question: input.question,
      options: [...(input.options ?? [])],
      defaultSuggestion: input.defaultSuggestion ?? "",
      answer: null,
      status: "OPEN",
      createdAt: nowIso(),
      answeredAt: null,
    });
    this.db
      .insert(userRequests)
      .values({
        id: request.id,
        taskId: request.taskId,
        instanceId: request.instanceId,
        requestType: request.requestType,
        question: request.question,
        options: request.options,
        defaultSuggestion: request.defaultSuggestion,
        answer: null,
        status: "OPEN",
        createdAt: request.createdAt,
        answeredAt: null,
      })
      .run();
    return request;
  }

  public latestOpenUserRequest(taskId: string): UserRequest | null {
    const row = this.db
      .select()
      .from(userRequests)
      .where(and(eq(userRequests.taskId, taskId), eq(userRequests.status, "OPEN")))
      .orderBy(desc(userRequests.createdAt))
      .get();
    return row ? this.#toUserRequest(row) : null;
  }

  public listUserRequests(taskId: string): readonly UserRequest[] {
    return this.db
      .select()
      .from(userRequests)
      .where(eq(userRequests.taskId, taskId))
      .orderBy(desc(userRequests.createdAt))
      .all()
      .map((row) => this.#toUserRequest(row));
  }

  public answerUserRequest(requestId: string, answer: string): UserRequest {
    const answered = nowIso();
    this.db
      .update(userRequests)
      .set({ answer, status: "ANSWERED", answeredAt: answered })
      .where(eq(userRequests.id, requestId))
      .run();
    const row = this.db
      .select()
      .from(userRequests)
      .where(eq(userRequests.id, requestId))
      .get();
    if (!row) {
      throw new Error(`User request not found: ${requestId}`);
    }
    return this.#toUserRequest(row);
  }

  #toUserRequest(row: typeof userRequests.$inferSelect): UserRequest {
    return UserRequestSchema.parse({
      id: row.id,
      taskId: row.taskId,
      instanceId: row.instanceId,
      requestType: row.requestType,
      question: row.question,
      options: row.options,
      defaultSuggestion: row.defaultSuggestion,
      answer: row.answer,
      status: row.status,
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
    });
  }

  // ---- 副作用账本 ----

  public recordSideEffect(input: {
    taskId: string;
    instanceId: string;
    toolName: string;
    idempotencyKey: string;
    riskLevel: SideEffectRecord["riskLevel"];
    summary: string;
  }): SideEffectRecord | null {
    const record = SideEffectRecordSchema.parse({
      id: randomUUID(),
      ...input,
      executedAt: nowIso(),
    });
    const inserted = this.db
      .insert(sideEffects)
      .values({
        id: record.id,
        taskId: record.taskId,
        instanceId: record.instanceId,
        toolName: record.toolName,
        idempotencyKey: record.idempotencyKey,
        riskLevel: record.riskLevel,
        summary: record.summary,
        executedAt: record.executedAt,
      })
      .onConflictDoNothing({ target: sideEffects.idempotencyKey })
      .run();
    if (inserted.changes === 0) return null;
    return record;
  }

  public listSideEffectKeys(taskId: string, instanceId: string): readonly string[] {
    return this.db
      .select({ idempotencyKey: sideEffects.idempotencyKey })
      .from(sideEffects)
      .where(and(eq(sideEffects.taskId, taskId), eq(sideEffects.instanceId, instanceId)))
      .all()
      .map((row) => row.idempotencyKey);
  }

  public listTaskSideEffects(taskId: string): readonly SideEffectRecord[] {
    return this.db
      .select()
      .from(sideEffects)
      .where(eq(sideEffects.taskId, taskId))
      .all()
      .map((row) =>
        SideEffectRecordSchema.parse({
          id: row.id,
          taskId: row.taskId,
          instanceId: row.instanceId,
          toolName: row.toolName,
          idempotencyKey: row.idempotencyKey,
          riskLevel: row.riskLevel,
          summary: row.summary,
          executedAt: row.executedAt,
        }),
      );
  }

  // ---- Run Checkpoint（多 Agent 运行状态快照） ----

  public saveRunCheckpoint(input: {
    taskId: string;
    rootInstanceId: string;
    state: Record<string, unknown>;
  }): void {
    this.db
      .insert(runCheckpoints)
      .values({
        taskId: input.taskId,
        rootInstanceId: input.rootInstanceId,
        state: input.state,
        updatedAt: nowIso(),
      })
      .onConflictDoUpdate({
        target: runCheckpoints.taskId,
        set: {
          rootInstanceId: input.rootInstanceId,
          state: input.state,
          updatedAt: nowIso(),
        },
      })
      .run();
  }

  public getRunCheckpoint(taskId: string): {
    rootInstanceId: string;
    state: Record<string, unknown>;
    updatedAt: string;
  } | null {
    const row = this.db
      .select()
      .from(runCheckpoints)
      .where(eq(runCheckpoints.taskId, taskId))
      .get();
    if (!row) return null;
    return {
      rootInstanceId: row.rootInstanceId,
      state: row.state,
      updatedAt: row.updatedAt,
    };
  }

  // ---- Run 会话（崩溃检测） ----

  public startRunSession(input: {
    taskId: string;
    rootInstanceId: string;
  }): RunSession {
    const session = RunSessionSchema.parse({
      id: `run-${randomUUID()}`,
      taskId: input.taskId,
      rootInstanceId: input.rootInstanceId,
      startedAt: nowIso(),
      endedAt: null,
      endReason: null,
    });
    this.db
      .insert(runSessions)
      .values({
        id: session.id,
        taskId: session.taskId,
        rootInstanceId: session.rootInstanceId,
        startedAt: session.startedAt,
        endedAt: null,
        endReason: null,
      })
      .run();
    return session;
  }

  public finishRunSession(sessionId: string, endReason: string): void {
    this.db
      .update(runSessions)
      .set({ endedAt: nowIso(), endReason })
      .where(and(eq(runSessions.id, sessionId), isNull(runSessions.endedAt)))
      .run();
  }

  public openRunSessions(taskId: string): readonly RunSession[] {
    return this.db
      .select()
      .from(runSessions)
      .where(and(eq(runSessions.taskId, taskId), isNull(runSessions.endedAt)))
      .all()
      .map((row) =>
        RunSessionSchema.parse({
          id: row.id,
          taskId: row.taskId,
          rootInstanceId: row.rootInstanceId,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          endReason: row.endReason,
        }),
      );
  }

  public listRunSessions(taskId: string): readonly RunSession[] {
    return this.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.taskId, taskId))
      .orderBy(desc(runSessions.startedAt))
      .all()
      .map((row) =>
        RunSessionSchema.parse({
          id: row.id,
          taskId: row.taskId,
          rootInstanceId: row.rootInstanceId,
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          endReason: row.endReason,
        }),
      );
  }

  /** 校验 role id 是否已注册（供 checkpoint 恢复时防御性检查）。 */
  public isKnownRoleId(roleId: string): boolean {
    return RunnableRoleIdSchema.safeParse(roleId).success;
  }
}
