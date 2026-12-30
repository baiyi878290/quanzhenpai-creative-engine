/**
 * 原生桌面控制出口
 *
 * 所有截图、鼠标、键盘、窗口、UIA、剪贴板动作都通过 scripts/desktop/desktop-control.ps1 执行，
 * 只依赖 Windows 自带 PowerShell 与 .NET，不引第三方依赖。
 *
 * 写操作（点击/输入/拖拽/关窗/UIA 调用）必须走 runLocked：多个助手会话并发时排队执行，
 * Windows 只有一个系统光标，串行是保证不互相打断的前提。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DesktopResult {
  ok: boolean;
  error?: string;
  [key: string]: unknown;
}

export type DesktopSelfTestKind = 'screen' | 'input' | 'keyboard' | 'window' | 'uia' | 'clipboard' | 'lock';

export interface DesktopSelfTestResult {
  ok: boolean;
  ms: number;
  detail: string;
}

interface DesktopStats {
  calls: number;
  queued: number;
  active: number;
  maxConcurrent: number;
  lastMs: number;
}

/** 每个动作的参数名 → 脚本参数；写操作标记 locked */
const ACTION_SPEC: Record<string, { args: string[]; locked: boolean; timeout: number }> = {
  'sys.info': { args: [], locked: false, timeout: 15000 },
  'screen.capture': { args: ['path', 'x', 'y', 'w', 'h'], locked: false, timeout: 25000 },
  'input.move': { args: ['x', 'y'], locked: true, timeout: 15000 },
  'input.click': { args: ['x', 'y', 'button', 'count'], locked: true, timeout: 20000 },
  'input.drag': { args: ['fromX', 'fromY', 'toX', 'toY', 'button', 'duration'], locked: true, timeout: 30000 },
  'input.scroll': { args: ['x', 'y', 'delta'], locked: true, timeout: 15000 },
  'input.type': { args: ['text'], locked: true, timeout: 30000 },
  'input.hotkey': { args: ['keys'], locked: true, timeout: 15000 },
  'window.list': { args: [], locked: false, timeout: 15000 },
  'window.focus': { args: ['hwnd', 'title'], locked: true, timeout: 20000 },
  'window.close': { args: ['hwnd', 'title'], locked: true, timeout: 20000 },
  'uia.tree': { args: ['hwnd', 'title', 'depth'], locked: false, timeout: 20000 },
  'uia.find': { args: ['hwnd', 'title', 'name', 'automationId', 'type'], locked: false, timeout: 20000 },
  'uia.invoke': { args: ['hwnd', 'title', 'name', 'automationId', 'type', 'op', 'value'], locked: true, timeout: 20000 },
  'clipboard.read': { args: [], locked: false, timeout: 15000 },
  'clipboard.write': { args: ['text'], locked: true, timeout: 15000 },
};

export function isLockedAction(action: string): boolean {
  return ACTION_SPEC[action]?.locked === true;
}

export class DesktopControl {
  private chain: Promise<unknown> = Promise.resolve();
  private active = 0;
  private stat: DesktopStats = { calls: 0, queued: 0, active: 0, maxConcurrent: 0, lastMs: 0 };

  constructor(private readonly scriptPath: string) {}

  get available(): boolean {
    try {
      return fs.existsSync(this.scriptPath);
    } catch {
      return false;
    }
  }

  stats(): DesktopStats {
    return { ...this.stat, active: this.active };
  }

  /** 只读动作：直接执行，不占串行队列 */
  run(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    return this.execute(action, args);
  }

  /** 写动作：进全局串行队列，同一时刻只有一个在跑 */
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
    if (!spec) return Promise.resolve({ ok: false, error: `未知动作：${action}` });
    if (!this.available) return Promise.resolve({ ok: false, error: '桌面控制脚本缺失：scripts/desktop/desktop-control.ps1' });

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

  /** 逐项自检：设置页按钮与门禁都走这里，保证两边判定一致 */
  async selfTest(kind: DesktopSelfTestKind): Promise<DesktopSelfTestResult> {
    const started = Date.now();
    const done = (ok: boolean, detail: string): DesktopSelfTestResult => ({ ok, ms: Date.now() - started, detail });
    try {
      if (kind === 'lock') {
        this.stat.maxConcurrent = 0;
        await Promise.all(
          Array.from({ length: 5 }, () =>
            this.runLocked('sys.info').then(() => new Promise((resolve) => setTimeout(resolve, 40))),
          ),
        );
        const max = this.stat.maxConcurrent;
        return done(max === 1, max === 1 ? '并发 5 个写操作，实际最大并发 1' : `并发失控：最大并发 ${max}`);
      }
      if (kind === 'screen') {
        const file = path.join(os.tmpdir(), `mcodex-selftest-${Date.now()}.png`);
        const shot = await this.run('screen.capture', { path: file });
        const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
        if (fs.existsSync(file)) fs.unlinkSync(file);
        return done(Boolean(shot.ok) && size > 1024, `截图 ${String(shot.width)}×${String(shot.height)}，${Math.round(size / 1024)} KB`);
      }
      if (kind === 'input') {
        const info = await this.run('sys.info');
        const cursor = (info.cursor || {}) as { x?: number; y?: number };
        const moved = await this.runLocked('input.move', { x: cursor.x ?? 0, y: cursor.y ?? 0 });
        return done(Boolean(moved.ok), `光标定位 ${String(moved.x)},${String(moved.y)}`);
      }
      if (kind === 'keyboard') {
        // 只按一下修饰键：既能证明注入通道可用，又不会触发任何应用的快捷键
        const pressed = await this.runLocked('input.hotkey', { keys: 'shift' });
        return done(Boolean(pressed.ok), pressed.ok ? '键盘注入通道可用' : String(pressed.error || '注入失败'));
      }
      if (kind === 'window') {
        const list = await this.run('window.list');
        const windows = Array.isArray(list.windows) ? list.windows : [];
        return done(windows.length > 0, `可见窗口 ${windows.length} 个`);
      }
      if (kind === 'clipboard') {
        const token = `QFRAME-${Date.now().toString(36)}`;
        await this.runLocked('clipboard.write', { text: token });
        // 系统剪贴板可能被其他应用（输入法、剪贴板工具）瞬时改写，读三次内命中即算通过
        let last = '';
        for (let i = 0; i < 3; i += 1) {
          const read = await this.run('clipboard.read');
          last = String(read.text ?? '');
          if (last === token) return done(true, `剪贴板往返 ${last}`);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
        return done(false, `剪贴板被改写，读到「${last.slice(0, 32) || '空'}」`);
      }
      // uia：用当前前台窗口取一层树，确认 UIA 通路可用
      const list = await this.run('window.list');
      const windows = (Array.isArray(list.windows) ? list.windows : []) as { hwnd?: number; title?: string }[];
      const target = windows.find((item) => item.title) || windows[0];
      if (!target?.hwnd) return done(false, '没有可用于 UIA 自检的窗口');
      const tree = await this.run('uia.tree', { hwnd: target.hwnd, depth: 1 });
      const count = Number(tree.count || 0);
      return done(Boolean(tree.ok) && count > 0, `「${String(target.title).slice(0, 18)}」读到 ${count} 个节点`);
    } catch (err) {
      return done(false, err instanceof Error ? err.message : String(err));
    }
  }
}
