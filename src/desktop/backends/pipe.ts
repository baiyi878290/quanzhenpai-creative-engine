/**
 * 常驻宿主通道（命名管道）
 *
 * 宿主是一个 STA 的 C# 进程（native/qframe-desktop-host），启动一次后常驻，
 * 每个动作只是管道上的一问一答，实测 sys.info 往返 P50 约 0.06ms。
 *
 * 连接策略：首次调用时拉起宿主并连管道（最多等 3 秒），失败则标记降级 30 秒，
 * 期间由门面走 PowerShell 通道，避免每次动作都白等一遍。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { timeoutOf, type DesktopBackend, type DesktopResult } from './types.js';

interface Pending {
  resolve: (value: DesktopResult) => void;
  timer: NodeJS.Timeout;
}

const CONNECT_WAIT_MS = 3000;
const DOWN_COOLDOWN_MS = 30000;

export class PipeBackend implements DesktopBackend {
  readonly name = 'pipe';
  private child: ChildProcess | null = null;
  private socket: net.Socket | null = null;
  private buffer = '';
  private pending = new Map<string, Pending>();
  private seq = 0;
  private connecting: Promise<boolean> | null = null;
  private downUntil = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private active = 0;
  private stat = { calls: 0, queued: 0, active: 0, maxConcurrent: 0, lastMs: 0 };
  private cachedCapabilities: Record<string, unknown> | null = null;

  constructor(
    private readonly hostPath: string,
    private readonly pipeName = 'qframe-desktop',
    /** 后台静默模式：宿主会硬拒绝前台动作，并降优先级、空闲自动退出 */
    private readonly options: { background?: boolean; idleExitSeconds?: number } = {},
  ) {}

  get available(): boolean {
    try {
      return fs.existsSync(this.hostPath);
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
    if (this.cachedCapabilities) return this.cachedCapabilities;
    const result = await this.run('sys.capabilities');
    if (!result.ok) return {};
    // 宿主的 result 字段在解析时已平铺到顶层，这里剔除协议层字段
    const { ok: _ok, ms: _ms, ...caps } = result as Record<string, unknown>;
    this.cachedCapabilities = caps;
    return caps;
  }

  run(action: string, args: Record<string, unknown> = {}): Promise<DesktopResult> {
    return this.execute(action, args);
  }

  /** 与 PowerShell 通道一致：写动作全局串行（系统只有一个光标） */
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
    this.chain = task.catch(() => undefined);
    return task;
  }

  dispose(): void {
    for (const [, item] of this.pending) clearTimeout(item.timer);
    this.pending.clear();
    try {
      this.socket?.destroy();
    } catch {
      /* 忽略 */
    }
    this.socket = null;
    this.connecting = null;
    try {
      this.child?.kill();
    } catch {
      /* 忽略 */
    }
    this.child = null;
  }

  private async execute(action: string, args: Record<string, unknown>): Promise<DesktopResult> {
    if (!this.available) {
      return { ok: false, error: `原生宿主缺失：${this.hostPath}`, errorCode: 'BACKEND_UNAVAILABLE' };
    }
    if (Date.now() < this.downUntil) {
      return { ok: false, error: '原生宿主刚失败，暂时不可用', errorCode: 'BACKEND_UNAVAILABLE' };
    }
    const connected = await this.ensureConnected();
    if (!connected || !this.socket) {
      return { ok: false, error: '原生宿主连接失败', errorCode: 'BACKEND_UNAVAILABLE' };
    }

    const id = `r${(this.seq += 1)}`;
    const started = Date.now();
    this.stat.calls += 1;
    const payload = `${JSON.stringify({ v: 1, id, action, args })}\n`;
    return new Promise<DesktopResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.stat.lastMs = Date.now() - started;
        resolve({ ok: false, error: `宿主动作超时：${action}`, errorCode: 'TIMEOUT' });
      }, timeoutOf(action));
      this.pending.set(id, {
        resolve: (value) => {
          this.stat.lastMs = Date.now() - started;
          resolve(value);
        },
        timer,
      });
      try {
        this.socket?.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.markDown();
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err), errorCode: 'BACKEND_UNAVAILABLE' });
      }
    });
  }

  private ensureConnected(): Promise<boolean> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(true);
    if (this.connecting) return this.connecting;
    this.connecting = this.connect().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connect(): Promise<boolean> {
    this.launch();
    const deadline = Date.now() + CONNECT_WAIT_MS;
    while (Date.now() < deadline) {
      const socket = await new Promise<net.Socket | null>((resolve) => {
        const candidate = net.connect(`\\\\.\\pipe\\${this.pipeName}`);
        candidate.once('connect', () => resolve(candidate));
        candidate.once('error', () => {
          candidate.destroy();
          resolve(null);
        });
      });
      if (socket) {
        this.attach(socket);
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    this.markDown();
    return false;
  }

  private launch(): void {
    if (this.child && !this.child.killed) return;
    try {
      const hostArgs = ['--pipe', this.pipeName, '--parent-pid', String(process.pid)];
      if (this.options.background) hostArgs.push('--background');
      if (this.options.idleExitSeconds !== undefined) hostArgs.push('--idle-exit', String(this.options.idleExitSeconds));
      this.child = spawn(this.hostPath, hostArgs, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      this.child.once('exit', () => {
        this.child = null;
        this.markDown();
      });
      this.child.once('error', () => {
        this.child = null;
        this.markDown();
      });
    } catch {
      this.child = null;
      this.markDown();
    }
  }

  private attach(socket: net.Socket): void {
    this.socket = socket;
    this.buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.onData(chunk));
    const drop = () => {
      if (this.socket === socket) this.socket = null;
      this.markDown();
    };
    socket.once('close', drop);
    socket.once('error', drop);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: Record<string, any>;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const item = this.pending.get(String(message.id));
      if (!item) continue;
      this.pending.delete(String(message.id));
      clearTimeout(item.timer);
      const error = message.error as { code?: string; message?: string } | undefined;
      item.resolve(
        message.ok
          ? { ok: true, ...(message.result as Record<string, unknown>), ms: message.ms }
          : { ok: false, error: error?.message ?? '宿主返回失败', errorCode: error?.code },
      );
    }
  }

  private markDown(): void {
    this.downUntil = Date.now() + DOWN_COOLDOWN_MS;
    this.cachedCapabilities = null;
    for (const [, item] of this.pending) {
      clearTimeout(item.timer);
      item.resolve({ ok: false, error: '原生宿主连接中断', errorCode: 'BACKEND_UNAVAILABLE' });
    }
    this.pending.clear();
  }
}
