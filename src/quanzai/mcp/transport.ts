/**
 * MCP 传输层：把「一行一个 JSON-RPC 帧」与具体进程解耦
 *
 * 真正跑的是子进程的 stdio；测试可以塞一个内存传输，
 * 这样协议边界（坏 JSON、对端退出、超时）都能在不联网、不起进程的情况下断言。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';

export interface LineTransport {
  /** 发送一行（内部会补换行） */
  send(line: string): void;
  /** 收到一行 */
  onData(handler: (line: string) => void): void;
  /** 对端退出 */
  onExit(handler: (code: number | null, stderr: string) => void): void;
  close(): void;
}

export interface StdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 保留 stderr 尾部多少字符，用于错误信息 */
  stderrLimit?: number;
}

export function createStdioTransport(opts: StdioTransportOptions): LineTransport {
  const stderrLimit = opts.stderrLimit ?? 2000;
  let stderr = '';
  const child: ChildProcess = spawn(opts.command, opts.args ?? [], {
    cwd: opts.cwd,
    env: { ...process.env, ...(opts.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // Windows 上 MCP 服务器常用 npx.cmd，必须经 shell 才能找到；
    // 命令来自用户自己的 mcp.json，属可信输入，这一点在文档里写明
    shell: process.platform === 'win32',
  });

  const dataHandlers: Array<(line: string) => void> = [];
  const exitHandlers: Array<(code: number | null, stderr: string) => void> = [];

  const rl = readline.createInterface({ input: child.stdout! });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    for (const handler of dataHandlers) handler(text);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-stderrLimit);
  });

  child.on('error', (err) => {
    stderr = `${stderr}\n启动失败：${err.message}`.slice(-stderrLimit);
    for (const handler of exitHandlers) handler(null, stderr);
  });

  child.on('exit', (code) => {
    for (const handler of exitHandlers) handler(code, stderr);
  });

  return {
    send: (line: string) => {
      if (!child.stdin || child.stdin.destroyed) return;
      child.stdin.write(`${line}\n`);
    },
    onData: (handler) => dataHandlers.push(handler),
    onExit: (handler) => exitHandlers.push(handler),
    close: () => {
      try {
        rl.close();
      } catch {
        // 已经关了
      }
      try {
        child.stdin?.end();
      } catch {
        // 忽略
      }
      try {
        child.kill();
      } catch {
        // 已经退出
      }
    },
  };
}

/** 内存传输：给门禁模拟一个「对端」 */
export interface MemoryTransport extends LineTransport {
  /** 模拟对端发来一行 */
  pushToClient(line: string): void;
  /** 客户端发出去的行 */
  sent(): string[];
  exit(code: number | null, stderr?: string): void;
  closed(): boolean;
}

export function createMemoryTransport(): MemoryTransport {
  const toClient: Array<(line: string) => void> = [];
  const exits: Array<(code: number | null, stderr: string) => void> = [];
  const outbox: string[] = [];
  let closed = false;
  return {
    send: (line) => outbox.push(line),
    onData: (handler) => toClient.push(handler),
    onExit: (handler) => exits.push(handler),
    close: () => {
      closed = true;
    },
    pushToClient: (line) => {
      for (const handler of toClient) handler(line);
    },
    sent: () => [...outbox],
    exit: (code, stderr = '') => {
      for (const handler of exits) handler(code, stderr);
    },
    closed: () => closed,
  };
}
