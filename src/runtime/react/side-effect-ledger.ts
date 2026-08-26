import type { ResumeRepository } from "../../storage/resume-repository.js";
import type { ToolRiskLevel } from "../../tools/registry/types.js";
import { toolCallFingerprint } from "./loop-guard.js";

const EFFECT_RISK_LEVELS: readonly ToolRiskLevel[] = ["write", "external", "destructive"];

/**
 * 高风险副作用账本：写风险工具成功执行后以幂等键落库；
 * Run 中断恢复后，相同工具 + 相同输入的调用会被识别为已执行副作用并跳过，
 * 避免重复修改文件、重复提交等不可逆操作。
 */
export class SideEffectLedger {
  public constructor(private readonly repo: ResumeRepository) {}

  /** 工具成功执行后调用：只有非 read 风险级别才记入账本。 */
  public record(input: {
    taskId: string;
    instanceId: string;
    toolName: string;
    toolInput: unknown;
    riskLevel: ToolRiskLevel;
    summary: string;
  }): boolean {
    if (!EFFECT_RISK_LEVELS.includes(input.riskLevel)) return false;
    const idempotencyKey = toolCallFingerprint(input.toolName, input.toolInput);
    const record = this.repo.recordSideEffect({
      taskId: input.taskId,
      instanceId: input.instanceId,
      toolName: input.toolName,
      idempotencyKey,
      riskLevel: input.riskLevel,
      summary: input.summary,
    });
    return record !== null;
  }

  /** 恢复运行时加载该实例已执行副作用键，交给 LoopGuard 去重。 */
  public executedKeys(taskId: string, instanceId: string): readonly string[] {
    return this.repo.listSideEffectKeys(taskId, instanceId);
  }

  public listTaskEffects(taskId: string): ReturnType<ResumeRepository["listTaskSideEffects"]> {
    return this.repo.listTaskSideEffects(taskId);
  }
}
