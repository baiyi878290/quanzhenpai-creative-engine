import { fork } from 'node:child_process';
import path from 'node:path';
import type { PluginEntry } from './loader.js';

export interface PluginInvokeOptions {
  /** 工作区根；仅当插件声明 permissions.fs = workspace 时才会传过去 */
  root?: string;
  timeoutMs?: number;
}

export interface PluginInvokeResult {
  ok: boolean;
  output?: string;
  error?: string;
  durationMs: number;
}

const DEFAULT_TIMEOUT = 30000;

/**
 * 插件执行宿主：每次调用 fork 一个独立子进程，插件代码永不进入主进程。
 * 崩溃、死循环、未捕获异常都被限制在子进程里，主进程只拿到一条错误文本。
 */
export class PluginHost {
  private seq = 0;

  constructor(private readonly opts: { bootstrapPath: string }) {}

  async invoke(entry: PluginEntry, tool: string, args: Record<string, unknown>, options: PluginInvokeOptions = {}): Promise<PluginInvokeResult> {
    const startedAt = Date.now();
    const main = entry.manifest?.main;
    if (!main) return { ok: false, error: '插件没有声明 main 入口', durationMs: 0 };
    const entryFile = path.join(entry.dir, main);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
    const callId = `c${++this.seq}`;

    // 只把工作区路径交给声明了 fs: workspace 的插件
    const ctx: Record<string, unknown> = {};
    if (entry.manifest?.permissions?.fs === 'workspace' && options.root) ctx.root = options.root;

    return new Promise<PluginInvokeResult>((resolve) => {
      let settled = false;
      let stderr = '';
      const child = fork(this.opts.bootstrapPath, [entryFile], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        // 主进程跑在 Electron 里，fork 出来的默认还是 Electron；显式要求以纯 Node 运行
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', QZ_PLUGIN_ID: entry.id },
        windowsHide: true,
      });

      const finish = (result: PluginInvokeResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill('SIGKILL');
        } catch {
          /* 已经退出 */
        }
        resolve({ ...result, durationMs: Date.now() - startedAt });
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: `插件执行超时（${timeoutMs}ms）`, durationMs: 0 });
      }, timeoutMs);

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = `${stderr}${chunk.toString('utf8')}`.slice(-2000);
      });

      child.on('message', (message: unknown) => {
        const payload = message as { kind?: string; callId?: string; ok?: boolean; output?: string; error?: string };
        if (payload?.kind !== 'result' || payload.callId !== callId) return;
        if (payload.ok) finish({ ok: true, output: payload.output ?? '', durationMs: 0 });
        else finish({ ok: false, error: payload.error || '插件返回失败但未给出原因', durationMs: 0 });
      });

      child.on('error', (err: Error) => {
        finish({ ok: false, error: `插件进程启动失败：${err.message}`, durationMs: 0 });
      });

      child.on('exit', (code) => {
        const tail = stderr.trim() ? `；stderr：${stderr.trim().split('\n').slice(-3).join(' | ')}` : '';
        finish({ ok: false, error: `插件进程异常退出（code=${code ?? 'null'}）${tail}`, durationMs: 0 });
      });

      try {
        child.send({ kind: 'invoke', callId, tool, args, ctx });
      } catch (err) {
        finish({ ok: false, error: `无法把调用发给插件：${(err as Error).message}`, durationMs: 0 });
      }
    });
  }

  dispose(): void {
    // 每次调用都是短命子进程，无需维护长连接；保留接口以便后续换成常驻 worker
  }
}
