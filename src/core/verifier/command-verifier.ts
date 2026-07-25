import type { ToolRegistry } from "../../tools/registry/tool-registry.js";
import type { SuccessCriterion } from "../task/completion-contract.js";
import type { Task } from "../task/types.js";

export interface CriterionVerificationResult {
  criterionId: string;
  required: boolean;
  status: "PASSED" | "FAILED" | "INCONCLUSIVE";
  summary: string;
  difference: string | null;
  details: Record<string, unknown>;
}

export interface TaskVerificationResult {
  passed: boolean;
  criteria: readonly CriterionVerificationResult[];
}

function unsupportedCriterion(criterion: SuccessCriterion): CriterionVerificationResult {
  return {
    criterionId: criterion.id,
    required: criterion.required,
    status: "INCONCLUSIVE",
    summary: `M1 尚不支持 ${criterion.verification.type} 验证`,
    difference: `没有可执行的 ${criterion.verification.type} verifier`,
    details: { verificationType: criterion.verification.type },
  };
}

function executionError(
  criterion: SuccessCriterion,
  error: unknown,
): CriterionVerificationResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    criterionId: criterion.id,
    required: criterion.required,
    status: "INCONCLUSIVE",
    summary: `${criterion.description}：验证器执行异常`,
    difference: `验证命令无法可靠执行：${message}`,
    details: { error: message, verificationType: criterion.verification.type },
  };
}

export class CommandVerifier {
  public constructor(
    private readonly tools: ToolRegistry,
    private readonly timeoutMs = 120_000,
  ) {}

  public async verify(
    task: Task,
    iterationId: string,
  ): Promise<TaskVerificationResult> {
    const criteria: CriterionVerificationResult[] = [];
    for (const criterion of task.completionContract.successCriteria) {
      if (criterion.verification.type !== "command") {
        criteria.push(unsupportedCriterion(criterion));
        continue;
      }
      try {
        const result = await this.tools.execute(
          "shell.test",
          { command: criterion.verification.command, timeoutMs: this.timeoutMs },
          { taskId: task.id, iterationId, workspacePath: task.workspacePath },
        );
        const output = result.output as {
          exitCode: number | null;
          timedOut: boolean;
          stdout: string;
          stderr: string;
        };
        const passed =
          result.ok &&
          !output.timedOut &&
          output.exitCode === criterion.verification.expectedExitCode;
        criteria.push({
          criterionId: criterion.id,
          required: criterion.required,
          status: passed ? "PASSED" : "FAILED",
          summary: passed
            ? `${criterion.description}：通过`
            : `${criterion.description}：未通过`,
          difference: passed
            ? null
            : output.timedOut
              ? `命令在 ${this.timeoutMs}ms 后超时`
              : `期望退出码 ${criterion.verification.expectedExitCode}，实际 ${output.exitCode ?? "signal"}`,
          details: {
            command: criterion.verification.command,
            expectedExitCode: criterion.verification.expectedExitCode,
            exitCode: output.exitCode,
            timedOut: output.timedOut,
            stdout: output.stdout,
            stderr: output.stderr,
            durationMs: result.durationMs,
            sideEffects: result.sideEffects,
          },
        });
      } catch (error) {
        criteria.push(executionError(criterion, error));
      }
    }
    return {
      passed: criteria.every((item) => !item.required || item.status === "PASSED"),
      criteria,
    };
  }
}
