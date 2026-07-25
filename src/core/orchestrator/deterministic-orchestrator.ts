import type { RoleRegistry } from "../../agent/roles/registry.js";
import type { RuntimeRepository } from "../../storage/runtime-repository.js";
import type { TaskService } from "../task/task-service.js";
import type { Task } from "../task/types.js";
import { TaskBudgetController } from "../budget/task-budget.js";
import { FakePlanner, FakePlannerStateSchema, type FileEditAction } from "../planner/fake-planner.js";
import { DeterministicRoleRouter, type RoleRoutingResult } from "../routing/role-router.js";
import type { RoutingContext } from "../routing/schemas.js";
import type { CommandVerifier, TaskVerificationResult } from "../verifier/command-verifier.js";
import type { ToolRegistry } from "../../tools/registry/tool-registry.js";

export interface RunTaskInput {
  taskId: string;
  action?: FileEditAction;
}

export interface RunTaskResult {
  task: Task;
  stopReason: string | null;
  iterationsExecuted: number;
  lastRouting: RoleRoutingResult | null;
}

const TASK_ALLOWED_TOOLS = ["fs.edit", "shell.test"] as const;

function routeContext(
  task: Task,
  state: ReturnType<typeof FakePlannerStateSchema.parse>,
  decision: "WRITE_FILE" | "VERIFY",
  remainingBudget: RoutingContext["remainingBudget"],
): RoutingContext {
  return {
    taskId: task.id,
    taskStatus: task.status,
    parentInstanceId: null,
    parentRoleId: null,
    localObjective:
      decision === "WRITE_FILE"
        ? `按用户提供的确定性动作更新文件以推进目标：${task.objective}`
        : `独立验证 Completion Contract：${task.objective}`,
    requiredCapabilities: decision === "WRITE_FILE" ? ["edit"] : ["verify"],
    requiresWrite: decision === "WRITE_FILE",
    unknowns: [],
    hasCandidateArtifact: decision === "VERIFY",
    verificationStatus: state.verificationStatus,
    progressStatus: "PROGRESSING",
    depth: 0,
    ancestorRoles: ["orchestrator"],
    objectiveFingerprint: `${task.id}:${decision}:${state.phase}`,
    remainingBudget,
    heldResources: [],
  };
}

export class DeterministicOrchestrator {
  readonly #router: DeterministicRoleRouter;

  public constructor(
    private readonly tasks: TaskService,
    private readonly runtime: RuntimeRepository,
    roles: RoleRegistry,
    private readonly tools: ToolRegistry,
    private readonly verifier: CommandVerifier,
    private readonly planner = new FakePlanner(),
    private readonly budget = new TaskBudgetController(),
  ) {
    this.#router = new DeterministicRoleRouter(roles);
  }

  public async run(input: RunTaskInput): Promise<RunTaskResult> {
    let task = this.tasks.get(input.taskId);
    if (["COMPLETED", "FAILED", "CANCELLED", "WAITING_USER", "PAUSED"].includes(task.status)) {
      return { task, stopReason: `TASK_${task.status}`, iterationsExecuted: 0, lastRouting: null };
    }

    const existingCheckpoint = this.runtime.getCheckpoint(task.id);
    let state = existingCheckpoint
      ? FakePlannerStateSchema.parse(existingCheckpoint.state)
      : this.planner.createState(input.action ?? null, new Date().toISOString());
    if (input.action && existingCheckpoint === null) {
      state = this.planner.createState(input.action, state.startedAt);
    }

    task = this.prepareTask(task);
    let runTurns = 0;
    let iterationsExecuted = 0;
    let lastRouting: RoleRoutingResult | null = null;

    while (true) {
      task = this.tasks.get(task.id);
      const budgetDecision = this.budget.evaluate(task.completionContract.budgets, {
        totalIterations: task.iterationCount,
        runTurns,
        startedAt: state.startedAt,
      });
      if (!budgetDecision.canContinue) {
        const stopReason = budgetDecision.stopReason ?? "BUDGET_EXHAUSTED";
        this.runtime.saveCheckpoint({
          taskId: task.id,
          iterationCount: task.iterationCount,
          state,
          stopReason,
          updatedAt: new Date().toISOString(),
        });
        this.runtime.appendEvent(task.id, "TASK_RUN_STOPPED", { reason: stopReason });
        if (task.status === "VERIFYING" || task.status === "RUNNING") {
          task = this.tasks.transition(task.id, "BLOCKED");
        }
        return { task, stopReason, iterationsExecuted, lastRouting };
      }

      const decision = this.planner.next(state);
      const decisionType = decision.type === "WRITE_FILE" ? "WRITE_FILE" : "VERIFY";
      const routingContext = routeContext(task, state, decisionType, budgetDecision.snapshot);
      lastRouting = this.#router.route({
        context: routingContext,
        taskAllowedTools: TASK_ALLOWED_TOOLS,
        parentAllowedTools: TASK_ALLOWED_TOOLS,
        requiredTools: decisionType === "WRITE_FILE" ? ["fs.edit"] : ["shell.test"],
        requestedResources:
          decision.type === "WRITE_FILE" ? [decision.path] : [],
        hasWriteIsolation: true,
      });
      this.runtime.appendEvent(task.id, "ROLE_ROUTED", {
        action: lastRouting.action,
        source: lastRouting.source,
        roleId: lastRouting.selection?.roleId ?? null,
        rejectedCandidates: lastRouting.rejectedCandidates,
      });
      if (lastRouting.action !== "DISPATCH" || !lastRouting.selection) {
        const stopReason = `ROUTING_${lastRouting.action}`;
        this.runtime.saveCheckpoint({
          taskId: task.id,
          iterationCount: task.iterationCount,
          state,
          stopReason,
          updatedAt: new Date().toISOString(),
        });
        this.runtime.appendEvent(task.id, "TASK_RUN_STOPPED", {
          reason: stopReason,
          routingReason: lastRouting.reason,
        });
        if (task.status === "RUNNING" || task.status === "VERIFYING") {
          task = this.tasks.transition(task.id, lastRouting.action === "ASK_USER" ? "WAITING_USER" : "BLOCKED");
        }
        return { task, stopReason, iterationsExecuted, lastRouting };
      }

      const roleId = lastRouting.selection.roleId;
      const iteration = this.runtime.startIteration(
        task.id,
        task.iterationCount + 1,
        roleId,
        decisionType,
      );
      this.runtime.appendEvent(task.id, "ITERATION_STARTED", {
        iterationId: iteration.id,
        sequence: iteration.sequence,
        roleId,
        action: decisionType,
      });
      runTurns += 1;
      iterationsExecuted += 1;

      if (decision.type === "WRITE_FILE") {
        try {
          const result = await this.tools.execute(
            "fs.edit",
            { path: decision.path, content: decision.content },
            { taskId: task.id, iterationId: iteration.id, workspacePath: task.workspacePath },
          );
          this.runtime.addEvidence({
            taskId: task.id,
            iterationId: iteration.id,
            criterionId: null,
            kind: "TOOL",
            status: result.ok ? "PASSED" : "FAILED",
            summary: result.summary,
            details: result.evidence,
          });
          state = this.planner.afterAction(state, result.ok);
          this.runtime.finishIteration(
            iteration.id,
            result.ok ? "SUCCEEDED" : "FAILED",
            result.summary,
          );
          this.completeIteration(task.id, state, null, result.ok ? 0.5 : 0);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          state = this.planner.afterAction(state, false);
          this.runtime.addEvidence({
            taskId: task.id,
            iterationId: iteration.id,
            criterionId: null,
            kind: "TOOL",
            status: "FAILED",
            summary: "文件动作执行失败",
            details: { error: message },
          });
          this.runtime.finishIteration(iteration.id, "FAILED", message);
          this.completeIteration(task.id, state, null, 0);
        }
        continue;
      }

      task = this.tasks.transition(task.id, "VERIFYING");
      const verification = await this.verifier.verify(task, iteration.id);
      this.persistVerification(task.id, iteration.id, verification);
      const difference = verification.criteria
        .filter((item) => item.status !== "PASSED")
        .map((item) => item.difference ?? item.summary)
        .join("; ") || null;
      state = this.planner.afterVerification(
        state,
        verification.passed ? "PASSED" : "FAILED",
        difference,
      );
      this.runtime.finishIteration(
        iteration.id,
        verification.passed ? "SUCCEEDED" : "FAILED",
        verification.passed ? "全部必需标准已通过" : difference ?? "验证失败",
      );
      this.completeIteration(
        task.id,
        state,
        verification.passed ? null : "VERIFICATION_FAILED",
        verification.passed
          ? 1
          : verification.criteria.filter((item) => item.status === "PASSED").length /
              verification.criteria.length,
      );
      if (verification.passed) {
        task = this.tasks.transition(task.id, "COMPLETED");
        this.runtime.appendEvent(task.id, "TASK_COMPLETED", {
          iterationId: iteration.id,
          evidenceCount: verification.criteria.length,
        });
        return { task, stopReason: null, iterationsExecuted, lastRouting };
      }
      task = this.tasks.transition(task.id, "RUNNING");
    }
  }

  private prepareTask(task: Task): Task {
    if (task.status === "DRAFT") {
      task = this.tasks.transition(task.id, "READY");
    }
    if (["READY", "BLOCKED", "VERIFYING"].includes(task.status)) {
      task = this.tasks.transition(task.id, "RUNNING");
    }
    return task;
  }

  private completeIteration(
    taskId: string,
    state: ReturnType<typeof FakePlannerStateSchema.parse>,
    stopReason: string | null,
    progressScore: number,
  ): void {
    const task = this.tasks.recordIteration(taskId, progressScore);
    this.runtime.saveCheckpoint({
      taskId,
      iterationCount: task.iterationCount,
      state,
      stopReason,
      updatedAt: new Date().toISOString(),
    });
    this.runtime.appendEvent(taskId, "CHECKPOINT_SAVED", {
      iterationCount: task.iterationCount,
      phase: state.phase,
      stopReason,
    });
  }

  private persistVerification(
    taskId: string,
    iterationId: string,
    verification: TaskVerificationResult,
  ): void {
    for (const criterion of verification.criteria) {
      this.runtime.addEvidence({
        taskId,
        iterationId,
        criterionId: criterion.criterionId,
        kind: "COMMAND",
        status: criterion.status,
        summary: criterion.summary,
        details: {
          ...criterion.details,
          difference: criterion.difference,
          required: criterion.required,
        },
      });
    }
    this.runtime.appendEvent(taskId, "VERIFICATION_FINISHED", {
      passed: verification.passed,
      criteria: verification.criteria.map((item) => ({
        id: item.criterionId,
        status: item.status,
        difference: item.difference,
      })),
    });
  }
}
