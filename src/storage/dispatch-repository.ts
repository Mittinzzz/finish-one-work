import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import {
  AgentInstanceSchema,
  DispatchAuditSchema,
  RoutingDecisionSchema,
  CriterionResultSchema,
  type AgentInstance,
  type AgentInstanceResult,
  type CriterionResult,
  type CriterionStatus,
  type DispatchAudit,
  type RoutingDecision,
} from "../core/dispatch/types.js";
import type { RunnableRoleId } from "../agent/roles/types.js";
import type * as schema from "./schema.js";
import {
  agentInstances,
  criteriaResults,
  dispatchAudits,
  routingDecisions,
  tasks,
} from "./schema.js";

function toInstance(row: typeof agentInstances.$inferSelect): AgentInstance {
  return AgentInstanceSchema.parse({
    id: row.id,
    taskId: row.taskId,
    parentInstanceId: row.parentInstanceId,
    roleId: row.roleId,
    roleVersion: row.roleVersion,
    objective: row.objective,
    objectiveFingerprint: row.objectiveFingerprint,
    depth: row.depth,
    status: row.status,
    routingDecisionId: row.routingDecisionId,
    budgetReserved: {
      turns: row.budgetReservedTurns,
      modelCalls: row.budgetReservedModelCalls,
      wallMs: row.budgetReservedWallMs,
    },
    budgetUsed: {
      turns: row.budgetUsedTurns,
      modelCalls: row.budgetUsedModelCalls,
      wallMs: row.budgetUsedWallMs,
    },
    result: row.result && Object.keys(row.result).length > 0
      ? row.result
      : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  });
}

export interface InsertAgentInstanceInput {
  id: string;
  taskId: string;
  parentInstanceId: string | null;
  roleId: RunnableRoleId;
  roleVersion: string;
  objective: string;
  objectiveFingerprint: string;
  depth: number;
  status: AgentInstance["status"];
  routingDecisionId: string | null;
  budgetReserved: AgentInstance["budgetReserved"];
  result: AgentInstanceResult | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
}

export interface AddCriterionResultInput {
  taskId: string;
  criterionId: string;
  status: CriterionStatus;
  summary: string;
  difference: string | null;
  evidenceIds: readonly string[];
  verifiedBy: CriterionResult["verifiedBy"];
  instanceId: string | null;
}

export class DispatchRepository {
  public constructor(private readonly db: BetterSQLite3Database<typeof schema>) {}

  public insertInstance(input: InsertAgentInstanceInput): AgentInstance {
    this.db
      .insert(agentInstances)
      .values({
        id: input.id,
        taskId: input.taskId,
        parentInstanceId: input.parentInstanceId,
        roleId: input.roleId,
        roleVersion: input.roleVersion,
        objective: input.objective,
        objectiveFingerprint: input.objectiveFingerprint,
        depth: input.depth,
        status: input.status,
        routingDecisionId: input.routingDecisionId,
        budgetReservedTurns: input.budgetReserved.turns,
        budgetReservedModelCalls: input.budgetReserved.modelCalls,
        budgetReservedWallMs: input.budgetReserved.wallMs,
        budgetUsedTurns: 0,
        budgetUsedModelCalls: 0,
        budgetUsedWallMs: 0,
        result: input.result ? input.result : {},
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
        startedAt: input.startedAt,
        finishedAt: null,
      })
      .run();
    return this.getInstance(input.id) as AgentInstance;
  }

  public getInstance(id: string): AgentInstance | null {
    const row = this.db.select().from(agentInstances).where(eq(agentInstances.id, id)).get();
    return row ? toInstance(row) : null;
  }

  public listTaskInstances(taskId: string): readonly AgentInstance[] {
    return this.db
      .select()
      .from(agentInstances)
      .where(eq(agentInstances.taskId, taskId))
      .orderBy(asc(agentInstances.createdAt))
      .all()
      .map(toInstance);
  }

  public listActiveTaskInstances(taskId: string): readonly AgentInstance[] {
    return this.listTaskInstances(taskId).filter(
      (instance) => !["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"].includes(instance.status),
    );
  }

  public listChildren(parentInstanceId: string): readonly AgentInstance[] {
    return this.db
      .select()
      .from(agentInstances)
      .where(eq(agentInstances.parentInstanceId, parentInstanceId))
      .orderBy(asc(agentInstances.createdAt))
      .all()
      .map(toInstance);
  }

  public updateInstance(
    id: string,
    patch: Partial<{
      status: AgentInstance["status"];
      budgetUsed: AgentInstance["budgetUsed"];
      budgetReserved: AgentInstance["budgetReserved"];
      result: AgentInstanceResult | null;
      startedAt: string | null;
      finishedAt: string | null;
    }>,
  ): AgentInstance | null {
    const current = this.getInstance(id);
    if (!current) return null;
    const updatedAt = new Date().toISOString();
    this.db
      .update(agentInstances)
      .set({
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.budgetUsed
          ? {
              budgetUsedTurns: patch.budgetUsed.turns,
              budgetUsedModelCalls: patch.budgetUsed.modelCalls,
              budgetUsedWallMs: patch.budgetUsed.wallMs,
            }
          : {}),
        ...(patch.budgetReserved
          ? {
              budgetReservedTurns: patch.budgetReserved.turns,
              budgetReservedModelCalls: patch.budgetReserved.modelCalls,
              budgetReservedWallMs: patch.budgetReserved.wallMs,
            }
          : {}),
        ...(patch.result !== undefined ? { result: patch.result ?? {} } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
        ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
        updatedAt,
      })
      .where(eq(agentInstances.id, id))
      .run();
    return this.getInstance(id);
  }

  public insertRoutingDecision(decision: RoutingDecision): RoutingDecision {
    this.db
      .insert(routingDecisions)
      .values({
        id: decision.id,
        taskId: decision.taskId,
        parentInstanceId: decision.parentInstanceId,
        roleId: decision.roleId,
        objectiveFingerprint: decision.objectiveFingerprint,
        consumedAt: null,
        expiresAt: decision.expiresAt,
        createdAt: decision.createdAt,
      })
      .run();
    return RoutingDecisionSchema.parse({
      ...decision,
      consumedAt: null,
    });
  }

  public getRoutingDecision(id: string): RoutingDecision | null {
    const row = this.db
      .select()
      .from(routingDecisions)
      .where(eq(routingDecisions.id, id))
      .get();
    return row
      ? RoutingDecisionSchema.parse({
          id: row.id,
          taskId: row.taskId,
          parentInstanceId: row.parentInstanceId,
          roleId: row.roleId,
          objectiveFingerprint: row.objectiveFingerprint,
          consumedAt: row.consumedAt,
          expiresAt: row.expiresAt,
          createdAt: row.createdAt,
        })
      : null;
  }

  public consumeRoutingDecision(id: string, consumedAt: string): RoutingDecision | null {
    const row = this.db
      .update(routingDecisions)
      .set({ consumedAt })
      .where(and(eq(routingDecisions.id, id), isNull(routingDecisions.consumedAt)))
      .run();
    if (row.changes === 0) return null;
    return this.getRoutingDecision(id);
  }

  public insertAudit(input: {
    taskId: string;
    parentInstanceId: string | null;
    decision: string;
    code: string;
    reason: string;
    objective: string;
  }): DispatchAudit {
    const audit = DispatchAuditSchema.parse({
      id: randomUUID(),
      taskId: input.taskId,
      parentInstanceId: input.parentInstanceId,
      decision: input.decision,
      code: input.code,
      reason: input.reason,
      objective: input.objective,
      createdAt: new Date().toISOString(),
    });
    this.db
      .insert(dispatchAudits)
      .values({
        id: audit.id,
        taskId: audit.taskId,
        parentInstanceId: audit.parentInstanceId,
        decision: audit.decision,
        code: audit.code,
        reason: audit.reason,
        objective: audit.objective,
        createdAt: audit.createdAt,
      })
      .run();
    return audit;
  }

  public listAudits(taskId: string): readonly DispatchAudit[] {
    return this.db
      .select()
      .from(dispatchAudits)
      .where(eq(dispatchAudits.taskId, taskId))
      .orderBy(asc(dispatchAudits.createdAt))
      .all()
      .map((row) =>
        DispatchAuditSchema.parse({
          id: row.id,
          taskId: row.taskId,
          parentInstanceId: row.parentInstanceId,
          decision: row.decision,
          code: row.code,
          reason: row.reason,
          objective: row.objective,
          createdAt: row.createdAt,
        }),
      );
  }

  public addCriterionResult(input: AddCriterionResultInput): CriterionResult {
    const result = CriterionResultSchema.parse({
      id: randomUUID(),
      ...input,
      evidenceIds: [...input.evidenceIds],
      createdAt: new Date().toISOString(),
    });
    this.db
      .insert(criteriaResults)
      .values({
        id: result.id,
        taskId: result.taskId,
        criterionId: result.criterionId,
        status: result.status,
        summary: result.summary,
        difference: result.difference,
        evidenceIds: result.evidenceIds,
        verifiedBy: result.verifiedBy,
        instanceId: result.instanceId,
        createdAt: result.createdAt,
      })
      .run();
    return result;
  }

  public listCriteriaResults(taskId: string): readonly CriterionResult[] {
    return this.db
      .select()
      .from(criteriaResults)
      .where(eq(criteriaResults.taskId, taskId))
      .orderBy(asc(criteriaResults.createdAt))
      .all()
      .map((row) =>
        CriterionResultSchema.parse({
          id: row.id,
          taskId: row.taskId,
          criterionId: row.criterionId,
          status: row.status,
          summary: row.summary,
          difference: row.difference,
          evidenceIds: row.evidenceIds,
          verifiedBy: row.verifiedBy,
          instanceId: row.instanceId,
          createdAt: row.createdAt,
        }),
      );
  }

  public latestCriteriaResults(taskId: string): readonly CriterionResult[] {
    const all = this.listCriteriaResults(taskId);
    const latest = new Map<string, CriterionResult>();
    for (const item of all) {
      latest.set(item.criterionId, item);
    }
    return [...latest.values()];
  }

  public taskStatus(taskId: string): string | null {
    const row = this.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    return row?.status ?? null;
  }

  public bulkUpdateStatus(ids: readonly string[], status: AgentInstance["status"]): void {
    if (ids.length === 0) return;
    this.db
      .update(agentInstances)
      .set({ status, updatedAt: new Date().toISOString(), finishedAt: new Date().toISOString() })
      .where(inArray(agentInstances.id, [...ids]))
      .run();
  }
}
