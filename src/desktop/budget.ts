/**
 * 单任务资源配额
 *
 * 为什么要有：串行只解决「并发打架」，不解决「一个任务跑十分钟」。
 * 模型很容易拼出 50 步的操作序列，后台静默模式下这会长时间占用宿主，
 * 所以每个工具调用都必须带一个配额实例，超限立刻中止并进审计。
 */

export interface BudgetLimits {
  /** 单任务最多动作数（一个 computer_act 调用内） */
  maxActions: number;
  /** 单任务最长墙钟时间（毫秒） */
  maxWallMs: number;
  /** 单任务最多 UIA 调用次数（observe/find/invoke 都算） */
  maxUiaCalls: number;
}

export const DEFAULT_BUDGET: BudgetLimits = {
  maxActions: 20,
  maxWallMs: 60_000,
  maxUiaCalls: 120,
};

export class BudgetExceeded extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'BudgetExceeded';
  }
}

export interface BudgetSnapshot {
  actions: number;
  uiaCalls: number;
  elapsedMs: number;
  limits: BudgetLimits;
}

export class DesktopBudget {
  private readonly limits: BudgetLimits;
  private readonly startedAt = Date.now();
  private actions = 0;
  private uiaCalls = 0;

  constructor(limits: Partial<BudgetLimits> = {}) {
    this.limits = { ...DEFAULT_BUDGET, ...limits };
  }

  /** 每次动作前调用；超限直接抛，由调用方转成可读失败文案 */
  spend(kind: 'action' | 'uia'): void {
    if (kind === 'action') this.actions += 1;
    else this.uiaCalls += 1;
    this.assertWithin();
  }

  assertWithin(): void {
    if (this.actions > this.limits.maxActions) {
      throw new BudgetExceeded(`本任务动作数已达上限（${this.limits.maxActions} 个），为免长时间占用已中止`);
    }
    if (this.uiaCalls > this.limits.maxUiaCalls) {
      throw new BudgetExceeded(`本任务界面查询次数已达上限（${this.limits.maxUiaCalls} 次），已中止`);
    }
    const elapsed = Date.now() - this.startedAt;
    if (elapsed > this.limits.maxWallMs) {
      throw new BudgetExceeded(`本任务耗时已达上限（${Math.round(this.limits.maxWallMs / 1000)} 秒），已中止`);
    }
  }

  snapshot(): BudgetSnapshot {
    return {
      actions: this.actions,
      uiaCalls: this.uiaCalls,
      elapsedMs: Date.now() - this.startedAt,
      limits: this.limits,
    };
  }
}
