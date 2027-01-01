/**
 * 插件子进程引导：由 PluginHost fork 起来，唯一职责是把一次调用转交给插件入口。
 *
 * 插件侧只需要导出 run(tool, args, ctx)，无需自己写进程通信。
 * 这里必须保持零依赖——它跑在最外层，任何引入都会拖慢每次插件调用。
 */

declare function require(id: string): unknown;

interface InvokeMessage {
  kind: 'invoke';
  callId: string;
  tool: string;
  args?: Record<string, unknown>;
  ctx?: Record<string, unknown>;
}

type PluginModule = { run?: (tool: string, args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown; default?: { run?: PluginModule['run'] } };

const entryFile = process.argv[2];

function reply(payload: Record<string, unknown>): void {
  try {
    process.send?.(payload);
  } catch {
    /* 主进程已断开 */
  }
}

function fail(callId: string, error: string): void {
  reply({ kind: 'result', callId, ok: false, error });
}

async function handle(message: InvokeMessage): Promise<void> {
  if (!message || message.kind !== 'invoke') return;
  try {
    if (!entryFile) throw new Error('缺少插件入口路径');
    const mod = require(entryFile) as PluginModule;
    const fn = typeof mod?.run === 'function' ? mod.run : typeof mod?.default?.run === 'function' ? mod.default.run : undefined;
    if (!fn) throw new Error('插件入口缺少 run(tool, args, ctx) 导出');
    const output = await fn(message.tool, message.args ?? {}, message.ctx ?? {});
    reply({
      kind: 'result',
      callId: message.callId,
      ok: true,
      output: typeof output === 'string' ? output : JSON.stringify(output ?? null),
    });
  } catch (err) {
    fail(message.callId, (err as Error)?.message ?? String(err));
  } finally {
    // 一次调用一个进程，回包后立即退出，避免残留
    process.exit(0);
  }
}

process.on('message', (message: unknown) => {
  void handle(message as InvokeMessage);
});

process.on('uncaughtException', (err: Error) => {
  fail('0', err?.message ?? String(err));
  process.exit(1);
});

process.on('unhandledRejection', (reason: unknown) => {
  fail('0', reason instanceof Error ? reason.message : String(reason));
  process.exit(1);
});
