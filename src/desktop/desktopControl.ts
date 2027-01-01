/**
 * 原生桌面控制门面
 *
 * 两条通道共用一套动作契约（见 backends/types.ts）：
 *  - pipe：常驻宿主，动作往返毫秒级，P0 起为默认；
 *  - powershell：原有实现，作为宿主不可用或某个动作尚未迁入宿主时的兜底。
 *
 * 写操作（点击/输入/拖拽/关窗/UIA 调用/写剪贴板）必须在通道内串行：
 * Windows 只有一个系统光标，并发写会互相打断。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PipeBackend } from './backends/pipe.js';
import { PowerShellBackend } from './backends/powershell.js';
import { errorText } from './errors.js';
import { ACTION_SPEC, isLockedAction, needsForeground, type DesktopBackend, type DesktopInteractionMode, type DesktopResult, type DesktopStats } from './backends/types.js';

export type { DesktopResult, DesktopStats } from './backends/types.js';
export { isLockedAction } from './backends/types.js';

export type DesktopSelfTestKind = 'screen' | 'input' | 'keyboard' | 'window' | 'uia' | 'clipboard' | 'lock';

export interface DesktopSelfTestResult {
  ok: boolean;
  ms: number;
  detail: string;
}

export interface DesktopControlOptions {
  /** auto：宿主可用就优先宿主，失败回落 PowerShell */
  mode?: 'auto' | 'pipe' | 'powershell';
  /** 宿主可执行文件路径（resources/native/QFrame.DesktopHost.exe） */
  hostPath?: string;
  pipeName?: string;
  /** 交互模式：background＝绝不抢焦点/注入真实键鼠（默认）；foreground＝允许真实注入 */
  interactionMode?: DesktopInteractionMode;
  /** 宿主空闲多久自动退出（秒），0 表示常驻 */
  idleExitSeconds?: number;
}

/** 这些错误说明「当前通道做不了」，可以换另一条通道再试一次 */
const FALLBACK_CODES = new Set(['UNSUPPORTED_IN_HOST', 'BACKEND_UNAVAILABLE', 'UNKNOWN_ACTION']);

export class DesktopControl {
  private readonly powershell: PowerShellBackend;
  private readonly pipe: PipeBackend | null;
  private readonly mode: 'auto' | 'pipe' | 'powershell';
  readonly interactionMode: DesktopInteractionMode;

  constructor(scriptPath: string, options: DesktopControlOptions = {}) {
    this.powershell = new PowerShellBackend(scriptPath);
    this.interactionMode = options.interactionMode ?? (process.env.MCODEX_DESKTOP_MODE === 'foreground' ? 'foreground' : 'background');
    this.pipe = options.hostPath
      ? new PipeBackend(options.hostPath, options.pipeName, {
          background: this.interactionMode === 'background',
          idleExitSeconds: options.idleExitSeconds,
        })
      : null;
    this.mode = options.mode ?? 'auto';
  }

  /** 后台静默模式下，凡是需要前台/真实注入的动作在执行前就挡掉，绝不发往宿主 */
  private blockedByMode(action: string): DesktopResult | null {
    if (this.interactionMode !== 'background' || !needsForeground(action)) return null;
    return {
      ok: false,
      errorCode: 'NEEDS_FOREGROUND',
      error: `后台静默模式不允许 ${action}（会抢占焦点或注入真实鼠标键盘）；请改用 uia.invoke / uia.scroll / uia.postkey，或在设置里临时切到「允许前台」`,
    };
  }

  get available(): boolean {
    return this.pick().available || this.other().available;
  }

  /** 当前首选通道名，设置页与门禁直接展示 */
  get backendName(): string {
    return this.pick().name;
  }

  run(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    const blocked = this.blockedByMode(action);
    if (blocked) return Promise.resolve(blocked);
    if (isLockedAction(action)) return this.runLocked(action, args);
    return this.dispatch(action, args, false);
  }

  runLocked(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    const blocked = this.blockedByMode(action);
    if (blocked) return Promise.resolve(blocked);
    return this.dispatch(action, args, true);
  }

  stats(): DesktopStats {
    const backend = this.pick();
    return { ...backend.stats(), backend: backend.name };
  }

  resetConcurrency(): void {
    this.pick().resetStats?.();
    this.other().resetStats?.();
  }

  async capabilities(): Promise<Record<string, unknown>> {
    const backend = this.pick();
    const caps = await backend.capabilities();
    return { ...caps, preferred: backend.name, fallback: this.other().name };
  }

  dispose(): void {
    this.pipe?.dispose();
  }

  private pick(): DesktopBackend {
    if (this.mode === 'powershell') return this.powershell;
    if (this.mode === 'pipe') return this.pipe ?? this.powershell;
    // auto：宿主文件在就先用宿主，连不上时 PipeBackend 自己会进入冷却并返回失败
    return this.pipe?.available ? this.pipe : this.powershell;
  }

  private other(): DesktopBackend {
    return this.pick() === this.pipe ? this.powershell : (this.pipe ?? this.powershell);
  }

  /** 主通道失败且原因属于「通道能力不足/不可用」时，自动用另一条通道重试一次 */
  private async dispatch(action: string, args: Record<string, unknown>, locked: boolean): Promise<DesktopResult> {
    const primary = this.pick();
    const result = locked ? await primary.runLocked(action, args) : await primary.run(action, args);
    if (result.ok) return result;
    const fallback = this.other();
    if (fallback === primary || !fallback.available) return result;
    if (!FALLBACK_CODES.has(String(result.errorCode ?? ''))) return result;
    return locked ? fallback.runLocked(action, args) : fallback.run(action, args);
  }

  /** 逐项自检：设置页按钮与门禁都走这里，保证两边判定一致 */
  async selfTest(kind: DesktopSelfTestKind): Promise<DesktopSelfTestResult> {
    const started = Date.now();
    const done = (ok: boolean, detail: string): DesktopSelfTestResult => ({ ok, ms: Date.now() - started, detail });
    try {
      if (kind === 'lock') {
        this.resetConcurrency();
        await Promise.all(
          Array.from({ length: 5 }, () =>
            this.runLocked('sys.info').then(() => new Promise((resolve) => setTimeout(resolve, 40))),
          ),
        );
        const max = this.stats().maxConcurrent;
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
      // uia：用当前前台窗口取一层树，确认 UIA 通路可用（P0 由 PowerShell 通道提供）
      const list = await this.run('window.list');
      const windows = (Array.isArray(list.windows) ? list.windows : []) as { hwnd?: number; title?: string }[];
      const target = windows.find((item) => item.title) || windows[0];
      if (!target?.hwnd) return done(false, '没有可用于 UIA 自检的窗口');
      const tree = await this.run('uia.tree', { hwnd: target.hwnd, depth: 1 });
      const count = Number(tree.count || 0);
      return done(Boolean(tree.ok) && count > 0, `「${String(target.title).slice(0, 18)}」读到 ${count} 个节点`);
    } catch (err) {
      return done(false, errorText(err));
    }
  }
}

/** 供门禁与测试直接构造动作表执行计划用 */
export const DESKTOP_ACTIONS = Object.keys(ACTION_SPEC);
