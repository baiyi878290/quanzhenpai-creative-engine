/**
 * 长任务提醒的判定（纯函数部分）
 *
 * 什么时候该弹通知，写死成一条可断言的规则：
 *  - 用户没开通知 → 不弹；
 *  - 任务失败 → 弹（失败最需要被看见）；
 *  - 任务成功但跑了很久（默认 45 秒以上）→ 弹（用户多半已经切走了）。
 * 短的、成功的任务不打扰。
 */

export interface RunOutcome {
  ok: boolean;
  durationMs: number;
}

export function shouldNotify(enabled: boolean, outcome: RunOutcome, slowMs = 45_000): boolean {
  if (!enabled) return false;
  if (!outcome.ok) return true;
  return outcome.durationMs >= slowMs;
}

/** 通知正文：一句话说清是哪一轮、跑了多久 */
export function notifyBody(outcome: RunOutcome, error?: string): string {
  const seconds = Math.max(1, Math.round(outcome.durationMs / 1000));
  if (!outcome.ok) return `任务失败（${seconds} 秒）：${(error || '没有更多详情').slice(0, 120)}`;
  return `任务完成（${seconds} 秒）`;
}
