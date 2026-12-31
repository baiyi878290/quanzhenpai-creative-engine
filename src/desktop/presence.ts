/**
 * 前后台隔离：后台任务给用户「让路」
 *
 * 后台静默模式已经不碰鼠标键盘了，但还有一个真实冲突：用户正在打字/操作时，
 * AI 若在同一个应用里连续改控件，用户看到的内容会跳。做法很土但有效——
 * 用 GetLastInputInfo 判断用户最近是否在输入，正在输入就让后台任务等一会儿再做。
 */
import type { DesktopControl } from './desktopControl.js';

export interface YieldOptions {
  enabled: boolean;
  /** 用户最近一次输入距今小于这个值，就认为「用户正在用」，先让路 */
  idleThresholdMs: number;
  /** 最多等多久，超时就直接干（避免用户一直动鼠标导致任务永远不动） */
  maxWaitMs: number;
}

export const DEFAULT_YIELD: YieldOptions = {
  enabled: true,
  idleThresholdMs: 800,
  maxWaitMs: 5000,
};

const POLITE_POLL_MS = 120;

/** 读系统空闲时长；读不到返回 null（老系统或调用失败时不阻塞任务） */
export async function idleMsOf(control: DesktopControl): Promise<number | null> {
  const result = await control.run('sys.idle');
  if (!result.ok) return null;
  const value = Number(result.idleMs);
  return Number.isFinite(value) ? value : null;
}

/**
 * 用户正在输入时等一会儿再执行。
 * 返回实际等待时长，门禁与审计用它证明「让路确实发生了」。
 */
export async function yieldToUser(
  control: DesktopControl,
  options: Partial<YieldOptions> = {},
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ waitedMs: number; skipped: string }> {
  const opts: YieldOptions = { ...DEFAULT_YIELD, ...options };
  if (!opts.enabled) return { waitedMs: 0, skipped: 'disabled' };

  const deadline = Date.now() + opts.maxWaitMs;
  let waitedMs = 0;
  for (;;) {
    const idle = await idleMsOf(control);
    if (idle === null) return { waitedMs, skipped: 'idle-unavailable' };
    if (idle >= opts.idleThresholdMs) return { waitedMs, skipped: '' };
    if (Date.now() >= deadline) return { waitedMs, skipped: 'timeout' };
    await sleep(POLITE_POLL_MS);
    waitedMs += POLITE_POLL_MS;
  }
}
