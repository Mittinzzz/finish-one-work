import type { AgentInstance } from "./types.js";
import { isTerminalInstanceStatus } from "./instance-lifecycle.js";
import {
  BudgetUsageDeltaSchema,
  type BudgetReservation,
  type BudgetUsageDelta,
} from "./types.js";

export interface LedgerEntry {
  reserved: BudgetReservation;
  used: BudgetUsageDelta;
}

const ZERO_USAGE: BudgetUsageDelta = { turns: 0, modelCalls: 0, wallMs: 0 };

/**
 * 父子预算账本：子预算从父预算预留，未使用部分在子实例结束后返还，
 * 已使用部分立即计入所有祖先与 Task 总账（root.used 即 Task 总账）。
 * DispatchService 是唯一写入口。
 */
export class BudgetLedger {
  readonly #entries = new Map<string, LedgerEntry>();
  readonly #children = new Map<string, string[]>();
  readonly #parentOf = new Map<string, string>();

  public register(instanceId: string, reserved: BudgetReservation): void {
    this.#entries.set(instanceId, {
      reserved: { ...reserved },
      used: { turns: 0, modelCalls: 0, wallMs: 0 },
    });
  }

  public attachChild(parentId: string, childId: string): void {
    const children = this.#children.get(parentId) ?? [];
    children.push(childId);
    this.#children.set(parentId, children);
    this.#parentOf.set(childId, parentId);
  }

  public get(instanceId: string): LedgerEntry | null {
    return this.#entries.get(instanceId) ?? null;
  }

  public parentOf(instanceId: string): string | null {
    return this.#parentOf.get(instanceId) ?? null;
  }

  public remove(instanceId: string): void {
    this.#entries.delete(instanceId);
    this.#parentOf.delete(instanceId);
    for (const [parentId, children] of this.#children) {
      const index = children.indexOf(instanceId);
      if (index >= 0) {
        children.splice(index, 1);
        this.#children.set(parentId, children);
      }
    }
  }

  private detachChild(parentId: string, childId: string): void {
    const children = this.#children.get(parentId) ?? [];
    const index = children.indexOf(childId);
    if (index >= 0) {
      children.splice(index, 1);
      this.#children.set(parentId, children);
    }
  }

  public childrenOf(instanceId: string): readonly string[] {
    return this.#children.get(instanceId) ?? [];
  }

  /** 父实例当前可分配额度：自身预留 - 自身已用（含后代贡献）- 活动子实例预留合计。 */
  public available(parentId: string): BudgetReservation {
    const parent = this.#entries.get(parentId);
    if (!parent) return { turns: 0, modelCalls: 0, wallMs: 0 };
    let reservedTurns = parent.reserved.turns - parent.used.turns;
    let reservedModelCalls = parent.reserved.modelCalls - parent.used.modelCalls;
    let reservedWallMs = parent.reserved.wallMs - parent.used.wallMs;
    for (const childId of this.childrenOf(parentId)) {
      const child = this.#entries.get(childId);
      if (!child) continue;
      reservedTurns -= child.reserved.turns;
      reservedModelCalls -= child.reserved.modelCalls;
      reservedWallMs -= child.reserved.wallMs;
    }
    return {
      turns: Math.max(0, reservedTurns),
      modelCalls: Math.max(0, reservedModelCalls),
      wallMs: Math.max(0, reservedWallMs),
    };
  }

  /** 从父额度内为子实例预留预算，受父份额上限约束；额度不足返回全零。 */
  public reserve(
    parentId: string,
    childId: string,
    request: BudgetReservation,
    shareLimit: number,
  ): BudgetReservation {
    const available = this.available(parentId);
    const parent = this.#entries.get(parentId);
    if (!parent || available.turns <= 0 || available.modelCalls <= 0 || available.wallMs <= 0) {
      return { turns: 0, modelCalls: 0, wallMs: 0 };
    }
    const granted: BudgetReservation = {
      turns: Math.max(
        1,
        Math.min(
          request.turns,
          available.turns,
          Math.max(1, Math.floor(shareLimit * parent.reserved.turns)),
        ),
      ),
      modelCalls: Math.max(
        1,
        Math.min(
          request.modelCalls,
          available.modelCalls,
          Math.max(1, Math.floor(shareLimit * parent.reserved.modelCalls)),
        ),
      ),
      wallMs: Math.max(
        1,
        Math.min(
          request.wallMs,
          available.wallMs,
          Math.max(1, Math.floor(shareLimit * parent.reserved.wallMs)),
        ),
      ),
    };
    this.register(childId, granted);
    this.attachChild(parentId, childId);
    return granted;
  }

  public consume(instanceId: string, delta: BudgetUsageDelta): BudgetUsageDelta {
    const entry = this.#entries.get(instanceId);
    if (!entry) return { ...ZERO_USAGE };
    entry.used = BudgetUsageDeltaSchema.parse({
      turns: entry.used.turns + delta.turns,
      modelCalls: entry.used.modelCalls + delta.modelCalls,
      wallMs: entry.used.wallMs + delta.wallMs,
    });
    // 已使用额度立即计入所有祖先与 Task 总账（root.used 即 Task 总账）。
    let cursor: string | null = this.#parentOf.get(instanceId) ?? null;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      const ancestor = this.#entries.get(cursor);
      if (!ancestor) break;
      ancestor.used.turns += delta.turns;
      ancestor.used.modelCalls += delta.modelCalls;
      ancestor.used.wallMs += delta.wallMs;
      cursor = this.#parentOf.get(cursor) ?? null;
    }
    return { ...entry.used };
  }

  /** 结算：未使用预留返还父级（削减子预留并解除占用）；已用额度已在 consume 时计入祖先。 */
  public settle(instanceId: string): BudgetUsageDelta {
    const entry = this.#entries.get(instanceId);
    if (!entry) return { ...ZERO_USAGE };
    const used = { ...entry.used };
    const unused = {
      turns: Math.max(0, entry.reserved.turns - used.turns),
      modelCalls: Math.max(0, entry.reserved.modelCalls - used.modelCalls),
      wallMs: Math.max(0, entry.reserved.wallMs - used.wallMs),
    };
    entry.reserved.turns -= unused.turns;
    entry.reserved.modelCalls -= unused.modelCalls;
    entry.reserved.wallMs -= unused.wallMs;

    const parentId = this.#parentOf.get(instanceId) ?? null;
    if (parentId) {
      this.detachChild(parentId, instanceId);
    }
    return used;
  }

  /** 消耗后需要持久化的祖先链（从父到根）。 */
  public ancestorsOf(instanceId: string): readonly string[] {
    const ancestors: string[] = [];
    let cursor = this.#parentOf.get(instanceId) ?? null;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      ancestors.push(cursor);
      cursor = this.#parentOf.get(cursor) ?? null;
    }
    return ancestors;
  }

  public taskUsage(rootInstanceId: string): BudgetUsageDelta {
    const root = this.#entries.get(rootInstanceId);
    return root ? { ...root.used } : { ...ZERO_USAGE };
  }

  public remaining(instanceId: string): BudgetReservation {
    const entry = this.#entries.get(instanceId);
    if (!entry) return { turns: 0, modelCalls: 0, wallMs: 0 };
    return {
      turns: Math.max(0, entry.reserved.turns - entry.used.turns),
      modelCalls: Math.max(0, entry.reserved.modelCalls - entry.used.modelCalls),
      wallMs: Math.max(0, entry.reserved.wallMs - entry.used.wallMs),
    };
  }

  /**
   * 从持久化实例行重建账本（崩溃/等待用户后恢复）。
   * 只 attach 非终态子实例：终态子实例在 settle 时已把未用预留返还父级
   * （reserved 已削减、父子关系已解除），取消实例的占用也应释放；
   * 若重新 attach 会把已计入父 used 的额度再扣一次，破坏守恒。
   */
  public static fromInstances(instances: readonly AgentInstance[]): BudgetLedger {
    const ledger = new BudgetLedger();
    const terminal = new Set<string>();
    for (const instance of instances) {
      ledger.#entries.set(instance.id, {
        reserved: { ...instance.budgetReserved },
        used: { ...instance.budgetUsed },
      });
      if (!isTerminalInstanceStatus(instance.status)) continue;
      terminal.add(instance.id);
    }
    for (const instance of instances) {
      if (!instance.parentInstanceId) continue;
      if (terminal.has(instance.id)) continue;
      ledger.attachChild(instance.parentInstanceId, instance.id);
    }
    return ledger;
  }
}
