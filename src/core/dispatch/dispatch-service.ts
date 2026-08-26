import { randomUUID } from "node:crypto";
import type { RoleRegistry } from "../../agent/roles/registry.js";
import type { ToolRegistry } from "../../tools/registry/tool-registry.js";
import type { DispatchRepository } from "../../storage/dispatch-repository.js";
import { assertInstanceTransition } from "./instance-lifecycle.js";
import { BudgetLedger } from "./budget-ledger.js";
import {
  objectiveFingerprint,
  type AgentInstance,
  type AgentInstanceResult,
  type BudgetReservation,
  type BudgetUsageDelta,
  type CriterionResult,
  type DispatchAudit,
  type DispatchInstanceRequest,
  type DispatchRejection,
  type DispatchRejectionCode,
  type RoutingDecision,
} from "./types.js";

export interface DispatchServiceOptions {
  taskMaxDepth?: number;
  taskMaxConcurrentInstances?: number;
  routingDecisionTtlMs?: number;
  now?: () => number;
}

export interface DispatchOutcome {
  instance: AgentInstance;
  grantedBudget: BudgetReservation;
}

const ACTIVE_TASK_STATUSES = new Set(["READY", "RUNNING", "VERIFYING"]);

const ACTIVE_INSTANCE_STATUSES = new Set([
  "CREATED",
  "RUNNING",
  "WAITING_CHILD",
  "WAITING_USER",
]);

export class DispatchRejectedError extends Error {
  public constructor(
    public readonly rejection: DispatchRejection,
  ) {
    super(rejection.reason);
    this.name = "DispatchRejectedError";
  }
}

/**
 * 唯一 Dispatch Service：所有 Agent Instance 的创建、状态迁移、
 * 预算预留/结算与取消传播都经由此服务，禁止任何旁路实例化。
 */
export class DispatchService {
  #ledger: BudgetLedger;
  readonly #taskMaxDepth: number;
  readonly #taskMaxConcurrentInstances: number;
  readonly #routingDecisionTtlMs: number;
  readonly #now: () => number;

  public constructor(
    private readonly repo: DispatchRepository,
    private readonly roles: RoleRegistry,
    private readonly tools: ToolRegistry,
    options: DispatchServiceOptions = {},
  ) {
    this.#ledger = new BudgetLedger();
    this.#taskMaxDepth = options.taskMaxDepth ?? 2;
    this.#taskMaxConcurrentInstances = options.taskMaxConcurrentInstances ?? 2;
    this.#routingDecisionTtlMs = options.routingDecisionTtlMs ?? 60_000;
    this.#now = options.now ?? Date.now;
  }

  public createRootInstance(input: {
    taskId: string;
    objective: string;
    budget: BudgetReservation;
  }): AgentInstance {
    const role = this.roles.get("orchestrator");
    const now = new Date(this.#now()).toISOString();
    const instance = this.repo.insertInstance({
      id: randomUUID(),
      taskId: input.taskId,
      parentInstanceId: null,
      roleId: "orchestrator",
      roleVersion: role.version,
      objective: input.objective,
      objectiveFingerprint: objectiveFingerprint(input.objective),
      depth: 0,
      status: "CREATED",
      routingDecisionId: null,
      budgetReserved: input.budget,
      result: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
    });
    this.#ledger.register(instance.id, input.budget);
    this.repo.insertAudit({
      taskId: input.taskId,
      parentInstanceId: null,
      decision: "ROOT_INSTANCE_CREATED",
      code: "OK",
      reason: "根 orchestrator 实例已创建",
      objective: input.objective,
    });
    return instance;
  }

  /** 路由通过后签发一次性派发凭证。 */
  public authorize(request: {
    taskId: string;
    parentInstanceId: string | null;
    roleId: AgentInstance["roleId"];
    objective: string;
  }): RoutingDecision {
    const now = this.#now();
    return this.repo.insertRoutingDecision({
      id: `route-${randomUUID()}`,
      taskId: request.taskId,
      parentInstanceId: request.parentInstanceId,
      roleId: request.roleId,
      objectiveFingerprint: objectiveFingerprint(request.objective),
      consumedAt: null,
      expiresAt: new Date(now + this.#routingDecisionTtlMs).toISOString(),
      createdAt: new Date(now).toISOString(),
    });
  }

  /**
   * 创建子 Agent Instance：校验一次性凭证、Task/父实例活跃、
   * Role 派发权限、深度、子实例数量、Task 并发、预算、循环目标
   * 与工具交集；全部通过才预留预算并持久化实例。
   */
  public dispatch(request: DispatchInstanceRequest): DispatchOutcome {
    const reject: (code: DispatchRejectionCode, reason: string) => never = (code, reason) => {
      throw this.#auditRejection(code, reason, request);
    };

    const decision = this.repo.getRoutingDecision(request.routingDecisionId);
    if (!decision) {
      reject(
        "ROUTING_DECISION_INVALID",
        "派发凭证不存在，未经过统一路由流程",
      );
    }
    const now = this.#now();
    if (decision.consumedAt) {
      reject(
        "ROUTING_DECISION_REPLAYED",
        `派发凭证已被消费（${decision.consumedAt}），禁止重放`,
      );
    }
    if (Date.parse(decision.expiresAt) <= now) {
      reject("ROUTING_DECISION_INVALID", "派发凭证已过期");
    }
    if (
      decision.taskId !== request.taskId ||
      decision.roleId !== request.roleId ||
      decision.objectiveFingerprint !== request.objectiveFingerprint ||
      (decision.parentInstanceId ?? null) !== (request.parentInstanceId ?? null)
    ) {
      reject(
        "ROUTING_DECISION_INVALID",
        "派发凭证与请求的 Task、父实例、Role 或目标指纹不匹配",
      );
    }

    const taskStatus = this.repo.taskStatus(request.taskId);
    if (!taskStatus || !ACTIVE_TASK_STATUSES.has(taskStatus)) {
      reject("TASK_NOT_ACTIVE", `Task 当前状态 ${taskStatus ?? "MISSING"} 不允许派发`);
    }

    const parent =
      request.parentInstanceId === null
        ? null
        : this.repo.getInstance(request.parentInstanceId);
    if (request.parentInstanceId !== null && !parent) {
      reject("PARENT_NOT_ACTIVE", "父实例不存在");
    }
    if (parent && !ACTIVE_INSTANCE_STATUSES.has(parent.status)) {
      reject("PARENT_NOT_ACTIVE", `父实例状态 ${parent.status} 不允许派发`);
    }

    const role = this.roles.get(request.roleId);
    if (request.roleVersion !== role.version) {
      reject("ROLE_NOT_ALLOWED", `Role 版本不匹配：期望 ${role.version}`);
    }
    const parentPolicy =
      parent === null
        ? this.roles.get("orchestrator").delegation
        : this.roles.get(parent.roleId).delegation;
    if (!parentPolicy.enabled || !parentPolicy.allowedRoles.includes(request.roleId)) {
      reject(
        "ROLE_NOT_ALLOWED",
        `父角色 ${parent?.roleId ?? "orchestrator"} 不允许派发 ${request.roleId}`,
      );
    }

    const depthLimit = Math.min(this.#taskMaxDepth, parentPolicy.maxDepth);
    if (request.depth > depthLimit) {
      reject(
        "DEPTH_EXCEEDED",
        `派发深度 ${request.depth} 超过上限 ${depthLimit}`,
      );
    }

    if (parent) {
      const children = this.repo.listChildren(parent.id);
      if (children.length >= parentPolicy.maxChildren) {
        reject(
          "CHILD_LIMIT_EXCEEDED",
          `父实例累计子实例 ${children.length} 已达上限 ${parentPolicy.maxChildren}`,
        );
      }
      const activeChildren = children.filter((child) =>
        ACTIVE_INSTANCE_STATUSES.has(child.status),
      );
      if (activeChildren.length >= parentPolicy.maxParallelChildren) {
        reject(
          "CHILD_LIMIT_EXCEEDED",
          `父实例并发子实例 ${activeChildren.length} 已达上限 ${parentPolicy.maxParallelChildren}`,
        );
      }
    }

    const runningInstances = this.repo
      .listTaskInstances(request.taskId)
      .filter((item) => item.status === "RUNNING");
    if (runningInstances.length >= this.#taskMaxConcurrentInstances) {
      reject(
        "TASK_CONCURRENCY_EXCEEDED",
        `Task 正在执行的实例 ${runningInstances.length} 已达并发上限 ${this.#taskMaxConcurrentInstances}`,
      );
    }

    const ancestorChain = this.ancestorChain(request.parentInstanceId);
    if (
      ancestorChain.some(
        (item) =>
          item.roleId === request.roleId &&
          item.objectiveFingerprint === request.objectiveFingerprint,
      )
    ) {
      reject(
        "OBJECTIVE_CYCLE",
        "相同 Role 与目标指纹已存在于活动祖先链，拒绝循环委派",
      );
    }

    const taskToolSet = new Set(request.taskAllowedTools);
    const parentToolSet = new Set(request.parentGrantableTools);
    for (const toolName of request.allowedTools) {
      this.tools.get(toolName);
      const withinRole = role.tools.includes(toolName);
      const withinTask = taskToolSet.has(toolName);
      const withinParent = parentToolSet.has(toolName);
      if (!withinRole || !withinTask || !withinParent) {
        reject(
          "TOOL_NOT_ALLOWED",
          `工具 ${toolName} 不在 Role、Task 授权与父下放权限的交集内` +
            `（role=${withinRole}, task=${withinTask}, parent=${withinParent}）`,
        );
      }
    }

    const consumed = this.repo.consumeRoutingDecision(
      request.routingDecisionId,
      new Date(now).toISOString(),
    );
    if (!consumed) {
      reject(
        "ROUTING_DECISION_REPLAYED",
        "派发凭证已被并发消费，拒绝重放",
      );
    }

    const instanceId = randomUUID();
    const parentIdForLedger =
      request.parentInstanceId ?? this.rootInstanceId(request.taskId);
    const granted = this.#ledger.reserve(
      parentIdForLedger,
      instanceId,
      request.budget,
      parentPolicy.budgetShareLimit,
    );
    if (granted.turns <= 0 || granted.modelCalls <= 0 || granted.wallMs <= 0) {
      this.#ledger.remove(instanceId);
      reject(
        "BUDGET_INSUFFICIENT",
        "父实例剩余预算不足以支付子实例预留",
      );
    }

    const createdAt = new Date(now).toISOString();
    const instance = this.repo.insertInstance({
      id: instanceId,
      taskId: request.taskId,
      parentInstanceId: request.parentInstanceId,
      roleId: request.roleId,
      roleVersion: role.version,
      objective: request.objective,
      objectiveFingerprint: request.objectiveFingerprint,
      depth: request.depth,
      status: "CREATED",
      routingDecisionId: request.routingDecisionId,
      budgetReserved: granted,
      result: null,
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
    });
    this.repo.insertAudit({
      taskId: request.taskId,
      parentInstanceId: request.parentInstanceId,
      decision: "INSTANCE_DISPATCHED",
      code: "OK",
      reason: `已创建 ${request.roleId} 实例并预留预算`,
      objective: request.objective,
    });
    return { instance, grantedBudget: granted };
  }

  public transition(instanceId: string, to: AgentInstance["status"]): AgentInstance {
    const current = this.repo.getInstance(instanceId);
    if (!current) {
      throw new Error(`Agent instance not found: ${instanceId}`);
    }
    assertInstanceTransition(current.status, to);
    const patch: Parameters<DispatchRepository["updateInstance"]>[1] = { status: to };
    if (to === "RUNNING" && current.startedAt === null) {
      patch.startedAt = new Date(this.#now()).toISOString();
    }
    if (["SUCCEEDED", "FAILED", "BLOCKED", "CANCELLED"].includes(to)) {
      patch.finishedAt = new Date(this.#now()).toISOString();
    }
    return this.repo.updateInstance(instanceId, patch) as AgentInstance;
  }

  public consume(instanceId: string, delta: BudgetUsageDelta): BudgetUsageDelta {
    const instance = this.repo.getInstance(instanceId);
    if (!instance) return { turns: 0, modelCalls: 0, wallMs: 0 };
    const used = this.#ledger.consume(instanceId, delta);
    this.repo.updateInstance(instanceId, { budgetUsed: used });
    for (const ancestorId of this.#ledger.ancestorsOf(instanceId)) {
      const ancestor = this.#ledger.get(ancestorId);
      if (ancestor) {
        this.repo.updateInstance(ancestorId, { budgetUsed: ancestor.used });
      }
    }
    return used;
  }

  /** 结算实例：未使用预算返还父级，已使用计入祖先与 Task 总账。 */
  public settle(
    instanceId: string,
    result: AgentInstanceResult,
  ): { instance: AgentInstance; used: BudgetUsageDelta } {
    const instance = this.repo.getInstance(instanceId);
    if (!instance) {
      throw new Error(`Agent instance not found: ${instanceId}`);
    }
    const used = this.#ledger.settle(instanceId);
    const settledReserved = this.#ledger.get(instanceId)?.reserved;
    const patch: Parameters<DispatchRepository["updateInstance"]>[1] = {
      budgetUsed: used,
      result,
      finishedAt: new Date(this.#now()).toISOString(),
    };
    if (settledReserved) {
      patch.budgetReserved = settledReserved;
    }
    this.repo.updateInstance(instanceId, patch);
    return { instance: this.repo.getInstance(instanceId) as AgentInstance, used };
  }

  /** 根 Task 取消：所有活动后代实例级联取消，证据保留。 */
  public cancelTask(taskId: string): readonly AgentInstance[] {
    const active = this.repo.listActiveTaskInstances(taskId);
    this.repo.bulkUpdateStatus(
      active.map((item) => item.id),
      "CANCELLED",
    );
    this.repo.insertAudit({
      taskId,
      parentInstanceId: null,
      decision: "TASK_CANCELLED",
      code: "OK",
      reason: `根 Task 取消，${active.length} 个活动实例已级联取消`,
      objective: "",
    });
    return active.map((item) => this.repo.getInstance(item.id)).filter((item) => item !== null);
  }

  /** 父实例取消：默认取消其所有活动后代。 */
  public cancelInstance(instanceId: string): readonly AgentInstance[] {
    const instance = this.repo.getInstance(instanceId);
    if (!instance) return [];
    const descendants = this.descendants(instanceId).filter((item) =>
      ACTIVE_INSTANCE_STATUSES.has(item.status),
    );
    const targets = [instance, ...descendants].filter((item) =>
      ACTIVE_INSTANCE_STATUSES.has(item.status),
    );
    this.repo.bulkUpdateStatus(
      targets.map((item) => item.id),
      "CANCELLED",
    );
    this.repo.insertAudit({
      taskId: instance.taskId,
      parentInstanceId: instance.parentInstanceId,
      decision: "INSTANCE_CANCELLED",
      code: "OK",
      reason: `实例取消，${targets.length} 个实例已级联取消`,
      objective: instance.objective,
    });
    return targets.map((item) => this.repo.getInstance(item.id)).filter((item) => item !== null);
  }

  /** 检查实例自身、任一祖先或根 Task 是否已请求取消。 */
  public cancellationRequested(instanceId: string): boolean {
    const instance = this.repo.getInstance(instanceId);
    if (!instance) return false;
    if (instance.status === "CANCELLED") return true;
    const taskStatus = this.repo.taskStatus(instance.taskId);
    if (taskStatus === "CANCELLED") return true;
    for (const ancestor of this.ancestorChain(instance.parentInstanceId)) {
      if (ancestor.status === "CANCELLED") return true;
    }
    return false;
  }

  public ancestorChain(parentInstanceId: string | null): readonly AgentInstance[] {
    const chain: AgentInstance[] = [];
    let cursor = parentInstanceId;
    const guard = new Set<string>();
    while (cursor) {
      if (guard.has(cursor)) break;
      guard.add(cursor);
      const instance = this.repo.getInstance(cursor);
      if (!instance) break;
      chain.push(instance);
      cursor = instance.parentInstanceId;
    }
    return chain;
  }

  public descendants(instanceId: string): readonly AgentInstance[] {
    const result: AgentInstance[] = [];
    const queue = [...this.repo.listChildren(instanceId)];
    const guard = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current || guard.has(current.id)) continue;
      guard.add(current.id);
      result.push(current);
      queue.push(...this.repo.listChildren(current.id));
    }
    return result;
  }

  public rootInstance(taskId: string): AgentInstance | null {
    const roots = this.repo
      .listTaskInstances(taskId)
      .filter((item) => item.parentInstanceId === null);
    // BLOCKED 重试会创建新 root；恢复与查询始终指向最新的根实例。
    return roots.at(-1) ?? null;
  }

  /**
   * 恢复 Task：从数据库实例行重建预算账本（M4）。
   * 上一进程的内存账本丢失后，root/used、活动子实例占用都能从持久化行恢复。
   */
  public restoreTask(taskId: string): AgentInstance | null {
    const instances = this.repo.listTaskInstances(taskId);
    const root = instances.find((item) => item.parentInstanceId === null) ?? null;
    if (!root) return null;
    this.#ledger = BudgetLedger.fromInstances(instances);
    this.repo.insertAudit({
      taskId,
      parentInstanceId: null,
      decision: "LEDGER_RESTORED",
      code: "OK",
      reason: `预算账本已从 ${instances.length} 个持久化实例重建`,
      objective: "",
    });
    return root;
  }

  /** 用户是否已将 Task 置为 PAUSED（跨进程通过数据库感知）。 */
  public taskPauseRequested(taskId: string): boolean {
    return this.repo.taskStatus(taskId) === "PAUSED";
  }

  public rootInstanceId(taskId: string): string {
    const root = this.rootInstance(taskId);
    if (!root) {
      throw new Error(`Task ${taskId} has no root orchestrator instance`);
    }
    return root.id;
  }

  public remainingBudget(instanceId: string): BudgetReservation {
    return this.#ledger.remaining(instanceId);
  }

  public taskUsage(taskId: string): BudgetUsageDelta {
    const root = this.rootInstance(taskId);
    if (root) {
      return { ...root.budgetUsed };
    }
    return { turns: 0, modelCalls: 0, wallMs: 0 };
  }

  public listAudits(taskId: string): readonly DispatchAudit[] {
    return this.repo.listAudits(taskId);
  }

  public recordRejection(input: {
    taskId: string;
    parentInstanceId: string | null;
    reason: string;
    objective: string;
  }): DispatchAudit {
    return this.repo.insertAudit({
      taskId: input.taskId,
      parentInstanceId: input.parentInstanceId,
      decision: "ROUTING_REJECTED",
      code: "POLICY",
      reason: input.reason,
      objective: input.objective,
    });
  }

  public addCriterionResult(input: Parameters<DispatchRepository["addCriterionResult"]>[0]): CriterionResult {
    return this.repo.addCriterionResult(input);
  }

  public latestCriteriaResults(taskId: string): readonly CriterionResult[] {
    return this.repo.latestCriteriaResults(taskId);
  }

  public listTaskInstances(taskId: string): readonly AgentInstance[] {
    return this.repo.listTaskInstances(taskId);
  }

  public getInstance(instanceId: string): AgentInstance | null {
    return this.repo.getInstance(instanceId);
  }

  #auditRejection(
    code: DispatchRejectionCode,
    reason: string,
    request: DispatchInstanceRequest,
  ): DispatchRejectedError {
    const rejection: DispatchRejection = { code, reason };
    this.repo.insertAudit({
      taskId: request.taskId,
      parentInstanceId: request.parentInstanceId,
      decision: "DISPATCH_REJECTED",
      code: rejection.code,
      reason: rejection.reason,
      objective: request.objective,
    });
    return new DispatchRejectedError(rejection);
  }
}
