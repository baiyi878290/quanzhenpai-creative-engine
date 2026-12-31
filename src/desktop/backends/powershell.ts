/**
 * PowerShell 通道（原有实现）
 *
 * 每个动作起一个 powershell.exe 进程，冷启动约 340ms，作为常驻宿主不可用时的兜底。
 * 行为与重构前完全一致：读动作直跑，写动作全局串行。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { ACTION_SPEC, type DesktopBackend, type DesktopResult } from './types.js';

export class PowerShellBackend implements DesktopBackend {
  readonly name = 'powershell';
  private chain: Promise<unknown> = Promise.resolve();
  private active = 0;
  private stat = { calls: 0, queued: 0, active: 0, maxConcurrent: 0, lastMs: 0 };

  constructor(private readonly scriptPath: string) {}

  get available(): boolean {
    try {
      return fs.existsSync(this.scriptPath);
    } catch {
      return false;
    }
  }

  stats() {
    return { ...this.stat, active: this.active };
  }

  resetStats(): void {
    this.stat.maxConcurrent = 0;
  }

  async capabilities(): Promise<Record<string, unknown>> {
    return { platform: 'win32', uia: true, ocr: false, sendinput: true, clipboard: true, backend: this.name };
  }

  run(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    return this.execute(action, args);
  }

  runLocked(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    this.stat.queued += 1;
    const task = this.chain.then(async () => {
      this.stat.queued -= 1;
      this.active += 1;
      this.stat.maxConcurrent = Math.max(this.stat.maxConcurrent, this.active);
      try {
        return await this.execute(action, args);
      } finally {
        this.active -= 1;
      }
    });
    // 队列本身不能因为一次失败断掉
    this.chain = task.catch(() => undefined);
    return task;
  }

  private execute(action: string, args: Record<string, unknown>): Promise<DesktopResult> {
    const spec = ACTION_SPEC[action];
    if (!spec) return Promise.resolve({ ok: false, error: `未知动作：${action}`, errorCode: 'UNKNOWN_ACTION' });
    if (!this.available) {
      return Promise.resolve({ ok: false, error: '桌面控制脚本缺失：scripts/desktop/desktop-control.ps1', errorCode: 'BACKEND_UNAVAILABLE' });
    }

    const argv: string[] = ['-NoProfile', '-NonInteractive', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath, '-Action', action];
    for (const key of spec.args) {
      const value = args[key];
      if (value === undefined || value === null || value === '') continue;
      argv.push(`-${key.charAt(0).toUpperCase()}${key.slice(1)}`, String(value));
    }

    const started = Date.now();
    this.stat.calls += 1;
    return new Promise<DesktopResult>((resolve) => {
      execFile('powershell.exe', argv, { windowsHide: true, timeout: spec.timeout, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        this.stat.lastMs = Date.now() - started;
        const text = String(stdout || '').trim();
        if (text) {
          try {
            const parsed = JSON.parse(text.slice(text.indexOf('{'))) as DesktopResult;
            resolve(parsed);
            return;
          } catch {
            // 落到下面的兜底
          }
        }
        const reason = error?.message || String(stderr || '').trim() || '桌面控制没有返回结果';
        resolve({ ok: false, error: reason.slice(0, 800) });
      });
    });
  }
}
