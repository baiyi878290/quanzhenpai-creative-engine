/**
 * 长任务进度（C5）
 *
 * 问题：能力包下载（几百 MB）、分享包打包这类长任务，界面上只有一个"下载中…"，
 * 既不知道到哪一步，也不知道还能不能等；中途失败也找不到"卡在哪一步"。
 *
 * 设计：
 * - **一个通道**：所有长任务登记到同一个 hub，主进程统一广播给窗口，渲染层只画一处；
 * - **阶段 + 百分比**：`percent` 允许为 `null`（不确定进度，例如下载总长未知）——
 *   宁可显示"进行中"也不编一个假百分数；
 * - **纯逻辑**：不碰 electron/fs，`onChange` 由调用方接到广播上，门禁可直接驱动。
 */
export type TaskState = 'running' | 'done' | 'error' | 'cancelled';

export interface TaskSnapshot {
  /** 任务键：同一键重复 start 会复用同一条，避免同一件事刷出好几行 */
  key: string;
  title: string;
  state: TaskState;
  /** 0–100；null 表示不确定进度 */
  percent: number | null;
  /** 当前阶段说明，如「下载中 / 解压中」 */
  phase: string;
  detail: string;
  /** 是否支持取消（不可中断的任务不给取消按钮，避免按了没反应） */
  cancelable: boolean;
  startedAt: number;
  endedAt: number;
}

export interface TaskHandle {
  /** 中断信号：耗时操作自己监听它，取消时能真的停下来 */
  signal: AbortSignal;
  update(patch: { percent?: number | null; phase?: string; detail?: string }): void;
  done(detail?: string): void;
  fail(error: string): void;
}

export interface TaskProgressOptions {
  now?: () => number;
  /** 保留多少条已完成记录（默认 5），避免长时间使用越攒越多 */
  keepFinished?: number;
  onChange?: (tasks: TaskSnapshot[]) => void;
}

function clampPercent(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

export class TaskProgress {
  private readonly tasks = new Map<string, TaskSnapshot>();
  private readonly controllers = new Map<string, AbortController>();
  private seq = 0;

  constructor(private readonly opts: TaskProgressOptions = {}) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private emit(): void {
    if (this.opts.onChange) this.opts.onChange(this.list());
  }

  /** 按开始时间排序：进行中在前，已完成按结束时间倒序 */
  list(): TaskSnapshot[] {
    const all = [...this.tasks.values()].map((task) => ({ ...task }));
    return all.sort((a, b) => {
      const runningDiff = Number(b.state === 'running') - Number(a.state === 'running');
      if (runningDiff !== 0) return runningDiff;
      return (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt);
    });
  }

  get(key: string): TaskSnapshot | null {
    const task = this.tasks.get(key);
    return task ? { ...task } : null;
  }

  /** 开始一个任务；同 key 若已在跑，直接返回同一个句柄（不会重复登记） */
  start(key: string, title: string, init: { phase?: string; percent?: number | null; detail?: string; cancelable?: boolean } = {}): TaskHandle {
    const existing = this.tasks.get(key);
    if (existing && existing.state === 'running') return this.handle(key);
    this.seq += 1;
    this.controllers.set(key, new AbortController());
    this.tasks.set(key, {
      key,
      title: title || key,
      state: 'running',
      percent: clampPercent(init.percent),
      phase: init.phase || '',
      detail: init.detail || '',
      cancelable: Boolean(init.cancelable),
      startedAt: this.now(),
      endedAt: 0,
    });
    this.trim();
    this.emit();
    return this.handle(key);
  }

  /**
   * 取消一个任务：只有声明了 cancelable 的任务能被取消，
   * 取消即 abort 它自己的信号，耗时操作（下载等）据此真的停下来。
   * @returns 是否真的取消成功
   */
  cancel(key: string): boolean {
    const task = this.tasks.get(key);
    if (!task || task.state !== 'running' || !task.cancelable) return false;
    const controller = this.controllers.get(key);
    if (controller) controller.abort();
    task.state = 'cancelled';
    task.phase = '已取消';
    task.detail = '用户取消';
    task.endedAt = this.now();
    this.emit();
    this.trim();
    return true;
  }

  /** 任务是否还在跑（供调用方在 await 之后确认要不要继续） */
  isRunning(key: string): boolean {
    const task = this.tasks.get(key);
    return Boolean(task && task.state === 'running');
  }

  private handle(key: string): TaskHandle {
    const controller = this.controllers.get(key) || new AbortController();
    const patch = (next: Partial<TaskSnapshot>) => {
      const task = this.tasks.get(key);
      if (!task || task.state !== 'running') return;
      Object.assign(task, next);
      this.emit();
    };
    return {
      signal: controller.signal,
      update: (change) => {
        patch({
          ...(change.percent !== undefined ? { percent: clampPercent(change.percent) } : {}),
          ...(change.phase !== undefined ? { phase: change.phase } : {}),
          ...(change.detail !== undefined ? { detail: change.detail } : {}),
        });
      },
      done: (detail) => {
        patch({ state: 'done', percent: 100, phase: '完成', detail: detail || '', endedAt: this.now() });
        this.controllers.delete(key);
        this.trim();
      },
      fail: (error) => {
        patch({ state: 'error', phase: '失败', detail: error || '未知原因', endedAt: this.now() });
        this.controllers.delete(key);
        this.trim();
      },
    };
  }

  /** 保留进行中的全部 + 最近 N 条已完成 */
  private trim(): void {
    const keep = Math.max(0, Math.floor(this.opts.keepFinished === undefined ? 5 : this.opts.keepFinished));
    const finished = [...this.tasks.values()]
      .filter((task) => task.state !== 'running')
      .sort((a, b) => (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt));
    finished.slice(keep).forEach((task) => this.tasks.delete(task.key));
  }

  /** 进行中的任务数（用于是否需要显示进度区） */
  runningCount(): number {
    return [...this.tasks.values()].filter((task) => task.state === 'running').length;
  }
}
