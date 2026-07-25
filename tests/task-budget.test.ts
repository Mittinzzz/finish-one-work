import { describe, expect, it } from "vitest";
import { TaskBudgetController } from "../src/core/budget/task-budget.js";
import { TaskBudgetSchema } from "../src/core/task/completion-contract.js";

const budget = TaskBudgetSchema.parse({
  maxIterations: 2,
  maxTurnsPerRun: 3,
  maxModelCalls: 4,
  maxWallTimeMinutes: 10,
});

describe("TaskBudgetController", () => {
  it("returns a remaining budget snapshot while work can continue", () => {
    const controller = new TaskBudgetController(() => Date.parse("2026-07-25T09:05:00.000Z"));
    const result = controller.evaluate(budget, {
      totalIterations: 1,
      runTurns: 1,
      usedModelCalls: 2,
      startedAt: "2026-07-25T09:00:00.000Z",
    });
    expect(result.canContinue).toBe(true);
    expect(result.snapshot).toMatchObject({
      remainingTurns: 2,
      remainingModelCalls: 2,
      remainingMinutes: 5,
    });
  });

  it("stops on iteration, turn and wall time hard limits", () => {
    const controller = new TaskBudgetController(() => Date.parse("2026-07-25T09:11:00.000Z"));
    expect(
      controller.evaluate(budget, {
        totalIterations: 2,
        runTurns: 0,
        startedAt: "2026-07-25T09:00:00.000Z",
      }).stopReason,
    ).toBe("MAX_ITERATIONS");
    expect(
      controller.evaluate(budget, {
        totalIterations: 0,
        runTurns: 3,
        startedAt: "2026-07-25T09:10:00.000Z",
      }).stopReason,
    ).toBe("MAX_TURNS");
    expect(
      controller.evaluate(budget, {
        totalIterations: 0,
        runTurns: 0,
        startedAt: "2026-07-25T09:00:00.000Z",
      }).stopReason,
    ).toBe("MAX_WALL_TIME");
  });
});
