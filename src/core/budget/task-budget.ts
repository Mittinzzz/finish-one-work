import type { TaskBudget } from "../task/completion-contract.js";
import type { BudgetSnapshot } from "../routing/schemas.js";

export type BudgetStopReason = "MAX_ITERATIONS" | "MAX_TURNS" | "MAX_WALL_TIME";

export interface BudgetUsage {
  totalIterations: number;
  runTurns: number;
  startedAt: string;
  usedModelCalls?: number;
  usedCostUsd?: number;
}

export interface BudgetDecision {
  canContinue: boolean;
  stopReason: BudgetStopReason | null;
  snapshot: BudgetSnapshot;
}

export class TaskBudgetController {
  public constructor(private readonly now: () => number = Date.now) {}

  public evaluate(budget: TaskBudget, usage: BudgetUsage): BudgetDecision {
    const elapsedMinutes = Math.max(0, (this.now() - Date.parse(usage.startedAt)) / 60_000);
    const remainingMinutes = Math.max(0, budget.maxWallTimeMinutes - elapsedMinutes);
    const usedModelCalls = usage.usedModelCalls ?? 0;
    const usedCostUsd = usage.usedCostUsd ?? 0;
    const remainingCostUsd =
      budget.maxCostUsd === null ? null : Math.max(0, budget.maxCostUsd - usedCostUsd);

    const snapshot: BudgetSnapshot = {
      remainingTurns: Math.max(0, budget.maxTurnsPerRun - usage.runTurns),
      remainingModelCalls: Math.max(0, budget.maxModelCalls - usedModelCalls),
      remainingMinutes,
      remainingCostUsd,
      remainingChildren: 3,
    };

    if (usage.totalIterations >= budget.maxIterations) {
      return { canContinue: false, stopReason: "MAX_ITERATIONS", snapshot };
    }
    if (usage.runTurns >= budget.maxTurnsPerRun) {
      return { canContinue: false, stopReason: "MAX_TURNS", snapshot };
    }
    if (remainingMinutes <= 0) {
      return { canContinue: false, stopReason: "MAX_WALL_TIME", snapshot };
    }
    return { canContinue: true, stopReason: null, snapshot };
  }
}
