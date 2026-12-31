/**
 * 急停开关
 *
 * 两条触发路径：
 *  1. 全局热键 Ctrl+Alt+Shift+Esc（主进程注册）；
 *  2. 看门狗：连续 3 次写操作失败自动急停。
 *
 * 急停后所有写操作被拒绝，只读动作仍然可用；需要显式 reset 才能恢复。
 * 用模块级单例，保证热键、工具、自检看到的是同一个状态。
 */
export class DesktopKillSwitch {
  private trippedAt: number | null = null;
  private reason = '';
  private consecutiveFailures = 0;

  get tripped(): boolean {
    return this.trippedAt !== null;
  }

  get detail(): { tripped: boolean; reason: string; at: number | null } {
    return { tripped: this.tripped, reason: this.reason, at: this.trippedAt };
  }

  trip(reason: string): void {
    if (this.tripped) return;
    this.trippedAt = Date.now();
    this.reason = reason;
  }

  reset(): void {
    this.trippedAt = null;
    this.reason = '';
    this.consecutiveFailures = 0;
  }

  /** 每次写操作后调用；连续失败达到阈值自动急停 */
  noteResult(ok: boolean): void {
    if (this.tripped) return;
    if (ok) {
      this.consecutiveFailures = 0;
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= 3) this.trip(`连续 ${this.consecutiveFailures} 次写操作失败，看门狗已急停`);
  }

  /** 写操作前的统一闸门：返回拒绝文案或 null */
  guard(): string | null {
    if (!this.tripped) return null;
    return `已急停（${this.reason}）。写操作全部拒绝，只读动作不受影响；确认安全后可调用 computer_app 的 reset_killswitch 恢复。`;
  }
}

export const desktopKillSwitch = new DesktopKillSwitch();
