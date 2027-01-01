/**
 * 导出队列（D3）
 *
 * 背景：成片导出、抽帧截图、分享包三类导出原来是三条独立路径，谁先点谁先跑，
 * 同时点两个就是两个 ffmpeg 抢 CPU；失败也没有统一的重试与"停在队列里等人处理"的地方。
 *
 * 设计：
 * - **串行**：一个队列跑一件事，后面的排队（limit 固定 1，不引入并发配置）；
 * - **自动重试 1 次**：`maxAttempts = 2`，可重试的失败（网络抖动、临时占位）自动再跑一次；
 *   取消、参数非法这类"重试也没用"的失败用 `retryable: false` 明确拒绝重跑；
 * - **失败留在队列里**：重试用尽后状态停 `error`，任务闭包仍保留，可手动 `retry()` 或 `skip()`；
 * - 本模块不碰 electron / ffmpeg：任务由调用方注入，门禁可以直接驱动整个队列。
 */
import { errorText } from './errors.js';

export type ExportJobKind = 'video' | 'frame' | 'share';
export type ExportJobStatus = 'queued' | 'running' | 'done' | 'error' | 'skipped';

export interface ExportJobResult {
  ok: boolean;
  path?: string;
  error?: string;
  /** 明确说"重试也没用"（取消、参数非法）；默认按可重试处理 */
  retryable?: boolean;
}

export interface ExportJob {
  id: string;
  kind: ExportJobKind;
  title: string;
  status: ExportJobStatus;
  attempts: number;
  maxAttempts: number;
  error: string;
  resultPath: string;
  createdAt: number;
  startedAt: number;
  endedAt: number;
}

export interface ExportQueueOptions {
  /** 含首次在内最多跑几次，默认 2（首次 + 重试 1 次） */
  maxAttempts?: number;
  /** 保留多少条历史（默认 30），防止长时间使用把列表撑爆 */
  keep?: number;
  now?: () => number;
  onChange?: (jobs: ExportJob[]) => void;
}

export class ExportQueue {
  private readonly jobs: ExportJob[] = [];
  private readonly tasks = new Map<string, () => Promise<ExportJobResult>>();
  private readonly waiters = new Map<string, (result: ExportJobResult) => void>();
  private chain: Promise<void> = Promise.resolve();
  private seq = 0;

  constructor(private readonly opts: ExportQueueOptions = {}) {}

  private maxAttempts(): number {
    return Math.max(1, Math.floor(this.opts.maxAttempts ?? 2));
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private emit(): void {
    if (this.opts.onChange) this.opts.onChange(this.list());
  }

  list(): ExportJob[] {
    return this.jobs.map((job) => ({ ...job }));
  }

  /** 队列里还没跑完的条数（不含当前正在跑的那条） */
  queuedCount(): number {
    return this.jobs.filter((job) => job.status === 'queued').length;
  }

  /** 入队并等待最终结果：串行执行，自动重试，返回值即最后一次尝试的结果 */
  run(kind: ExportJobKind, title: string, task: () => Promise<ExportJobResult>): Promise<ExportJobResult> {
    const job: ExportJob = {
      id: `ex${++this.seq}`,
      kind,
      title: title || kind,
      status: 'queued',
      attempts: 0,
      maxAttempts: this.maxAttempts(),
      error: '',
      resultPath: '',
      createdAt: this.now(),
      startedAt: 0,
      endedAt: 0,
    };
    this.jobs.push(job);
    this.trim();
    this.tasks.set(job.id, task);
    this.emit();
    const done = new Promise<ExportJobResult>((resolve) => this.waiters.set(job.id, resolve));
    this.chain = this.chain.then(() => this.execute(job));
    return done;
  }

  /** 手动重试一条失败任务：把它重新排到队尾 */
  retry(id: string): boolean {
    const job = this.jobs.find((item) => item.id === id);
    if (!job || job.status !== 'error' || !this.tasks.has(id)) return false;
    job.status = 'queued';
    job.attempts = 0;
    job.error = '';
    job.startedAt = 0;
    job.endedAt = 0;
    this.emit();
    const done = new Promise<ExportJobResult>((resolve) => this.waiters.set(id, resolve));
    this.chain = this.chain.then(() => this.execute(job));
    void done;
    return true;
  }

  /** 放弃一条失败任务：状态转 skipped，同时把它的等待方解开 */
  skip(id: string): boolean {
    const job = this.jobs.find((item) => item.id === id);
    if (!job || job.status !== 'error') return false;
    job.status = 'skipped';
    job.endedAt = this.now();
    this.tasks.delete(id);
    this.emit();
    const waiter = this.waiters.get(id);
    this.waiters.delete(id);
    if (waiter) waiter({ ok: false, error: job.error || '已跳过' });
    return true;
  }

  private trim(): void {
    const keep = Math.max(1, Math.floor(this.opts.keep ?? 30));
    const doneStates: ExportJobStatus[] = ['done', 'error', 'skipped'];
    while (this.jobs.length > keep) {
      const index = this.jobs.findIndex((job) => doneStates.includes(job.status));
      if (index < 0) break;
      const [removed] = this.jobs.splice(index, 1);
      this.tasks.delete(removed.id);
      this.waiters.delete(removed.id);
    }
  }

  private async execute(job: ExportJob): Promise<void> {
    const task = this.tasks.get(job.id);
    if (!task || job.status !== 'queued') {
      const waiter = this.waiters.get(job.id);
      this.waiters.delete(job.id);
      if (waiter) waiter({ ok: false, error: job.status === 'skipped' ? '已跳过' : '任务已失效' });
      return;
    }
    job.status = 'running';
    job.startedAt = this.now();
    this.emit();
    let result: ExportJobResult = { ok: false, error: '未执行' };
    while (job.attempts < job.maxAttempts) {
      job.attempts += 1;
      try {
        result = await task();
      } catch (err) {
        result = { ok: false, error: errorText(err) };
      }
      if (result && result.ok) break;
      job.error = (result && result.error) || '未知原因';
      this.emit();
      // 明确不可重试（取消/参数非法）时不浪费一次重跑
      if (result && result.retryable === false) break;
    }
    job.status = result && result.ok ? 'done' : 'error';
    job.resultPath = (result && result.path) || '';
    job.endedAt = this.now();
    if (job.status === 'done') job.error = '';
    this.emit();
    const waiter = this.waiters.get(job.id);
    this.waiters.delete(job.id);
    if (waiter) waiter(result);
  }
}
