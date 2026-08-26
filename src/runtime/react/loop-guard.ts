import { createHash } from "node:crypto";
import type { ToolRiskLevel } from "../../tools/registry/types.js";

export interface ReActLoopGuardOptions {
  duplicateStopThreshold: number;
  noProgressWarningThreshold: number;
  noProgressStopThreshold: number;
}

export interface GuardedToolCall {
  fingerprint: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
}

export interface LoopGuardNotice {
  warning: string | null;
  stopReason: string | null;
}

export interface BeforeToolCallResult extends GuardedToolCall, LoopGuardNotice {
  skip: boolean;
}

const DEFAULT_OPTIONS: ReActLoopGuardOptions = {
  duplicateStopThreshold: 2,
  noProgressWarningThreshold: 2,
  noProgressStopThreshold: 3,
};

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableValue(item)]),
    );
  }
  return value;
}

function fingerprint(...values: unknown[]): string {
  const hash = createHash("sha256");
  for (const value of values) {
    hash.update(JSON.stringify(stableValue(value)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

/** 工具调用幂等键：同一工具名 + 规范化输入得到稳定指纹，副作用账本与 LoopGuard 共用。 */
export function toolCallFingerprint(toolName: string, input: unknown): string {
  return fingerprint(toolName, input);
}

function hasConcreteSideEffect(sideEffects: readonly string[]): boolean {
  return sideEffects.some((sideEffect) => !sideEffect.endsWith(":unknown"));
}

function assertOptions(options: ReActLoopGuardOptions): void {
  for (const [name, value] of Object.entries(options)) {
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
  }
  if (options.noProgressWarningThreshold >= options.noProgressStopThreshold) {
    throw new Error("noProgressWarningThreshold must be lower than noProgressStopThreshold");
  }
}

export class ReActLoopGuard {
  readonly #options: ReActLoopGuardOptions;
  readonly #seenCalls = new Set<string>();
  readonly #seenReadObservations = new Set<string>();
  readonly #resumedEffectKeys = new Set<string>();
  #duplicateStreak = 0;
  #noProgressStreak = 0;
  #noProgressWarningSent = false;

  public constructor(
    options: Partial<ReActLoopGuardOptions> = {},
    resumedEffectKeys: readonly string[] = [],
  ) {
    this.#options = { ...DEFAULT_OPTIONS, ...options };
    assertOptions(this.#options);
    for (const key of resumedEffectKeys) {
      this.#resumedEffectKeys.add(key);
    }
  }

  /** 恢复运行时预置上一进程已执行的高风险副作用键。 */
  public seedResumedEffectKeys(keys: readonly string[]): void {
    for (const key of keys) {
      this.#resumedEffectKeys.add(key);
    }
  }

  public beforeToolCall(
    toolName: string,
    input: unknown,
    riskLevel: ToolRiskLevel,
  ): BeforeToolCallResult {
    const callFingerprint = fingerprint(toolName, input);
    if (this.#resumedEffectKeys.has(callFingerprint)) {
      this.#duplicateStreak += 1;
      const stopReason = this.#duplicateStreak >= this.#options.duplicateStopThreshold
        ? `连续 ${this.#duplicateStreak} 次请求已执行过的相同工具调用，未产生新进展`
        : null;
      return {
        fingerprint: callFingerprint,
        toolName,
        riskLevel,
        skip: true,
        warning: stopReason
          ? null
          : `恢复运行：${toolName} 的该副作用在上一进程中已执行并记录在案，本次跳过以避免重复副作用。请使用已有结果或选择不同的动作。`,
        stopReason,
      };
    }
    if (!this.#seenCalls.has(callFingerprint)) {
      this.#duplicateStreak = 0;
      return {
        fingerprint: callFingerprint,
        toolName,
        riskLevel,
        skip: false,
        warning: null,
        stopReason: null,
      };
    }

    this.#duplicateStreak += 1;
    const stopReason = this.#duplicateStreak >= this.#options.duplicateStopThreshold
      ? `连续 ${this.#duplicateStreak} 次请求已执行过的相同工具调用，未产生新进展`
      : null;
    return {
      fingerprint: callFingerprint,
      toolName,
      riskLevel,
      skip: true,
      warning: stopReason
        ? null
        : `已跳过重复调用 ${toolName}：参数与本轮先前调用相同。请使用已有结果、改用不同且必要的动作，或直接返回结果。`,
      stopReason,
    };
  }

  public afterToolCall(
    call: GuardedToolCall,
    outcome: { ok: boolean; observation: unknown; sideEffects: readonly string[] },
  ): LoopGuardNotice {
    const stateChanged = outcome.ok && hasConcreteSideEffect(outcome.sideEffects);
    if (stateChanged) {
      this.#seenCalls.clear();
      this.#seenReadObservations.clear();
    }
    this.#seenCalls.add(call.fingerprint);

    let madeProgress = outcome.ok;
    if (outcome.ok && call.riskLevel === "read") {
      const observationFingerprint = fingerprint(call.toolName, outcome.observation);
      madeProgress = !this.#seenReadObservations.has(observationFingerprint);
      this.#seenReadObservations.add(observationFingerprint);
    }

    if (madeProgress) {
      this.#noProgressStreak = 0;
      this.#noProgressWarningSent = false;
      return { warning: null, stopReason: null };
    }

    this.#noProgressStreak += 1;
    if (this.#noProgressStreak >= this.#options.noProgressStopThreshold) {
      return {
        warning: null,
        stopReason: `连续 ${this.#noProgressStreak} 次工具调用没有产生新证据或有效结果`,
      };
    }
    if (
      this.#noProgressStreak >= this.#options.noProgressWarningThreshold &&
      !this.#noProgressWarningSent
    ) {
      this.#noProgressWarningSent = true;
      return {
        warning: `连续 ${this.#noProgressStreak} 次工具调用没有产生新进展。不要盲目重试；请改变策略、基于已有证据返回结果，或说明阻塞原因。`,
        stopReason: null,
      };
    }
    return { warning: null, stopReason: null };
  }
}
