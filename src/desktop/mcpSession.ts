/**
 * 常驻 MCP 会话管理
 *
 * 与一次性调用（integrations:run）的区别：
 *  · 服务进程常驻，会话只初始化一次
 *  · 启动即缓存 tools/list，界面与 Agent 都能先看到工具清单
 *  · 支持启停、重启、鉴权 token、崩溃自动重连
 *  · stderr 落 traces/mcp-<id>.log，便于排查
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export interface McpServerConfig {
  id: string;
  name: string;
  command: string;
  /** 命令行参数字符串，按空白切分并支持引号 */
  args: string;
  enabled: boolean;
  /** 以 MCODE_MCP_TOKEN 注入子进程环境，供需要鉴权的服务读取 */
  token: string;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface McpServerState {
  id: string;
  name: string;
  command: string;
  enabled: boolean;
  status: 'stopped' | 'starting' | 'ready' | 'error';
  pid: number | null;
  error: string;
  restarts: number;
  tools: McpToolInfo[];
}

interface Session {
  config: McpServerConfig;
  child: ChildProcess | null;
  status: McpServerState['status'];
  error: string;
  tools: McpToolInfo[];
  restarts: number;
  buffer: string;
  nextId: number;
  pending: Map<number, (msg: any) => void>;
  deliberateStop: boolean;
}

const PROTOCOL_VERSION = '2024-11-05';
const INIT_TIMEOUT = 20_000;
const CALL_TIMEOUT = 120_000;
const MAX_RESTARTS = 3;

/** 按空白切分参数，保留引号包裹的整体（MCP 启动命令常见形式） */
export function tokenizeArgs(raw: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    out.push(match[1] ?? match[2] ?? match[3]);
  }
  return out;
}

function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export class McpSessionManager {
  private readonly serversFile: string;
  private readonly traceDir: string;
  private readonly sessions = new Map<string, Session>();
  private readonly events = new EventEmitter();
  private configs: McpServerConfig[];

  constructor(private readonly dir: string) {
    this.serversFile = path.join(dir, 'servers.json');
    this.traceDir = path.join(dir, 'traces');
    this.configs = this.readConfigs();
  }

  /* ── 配置 ── */

  listStates(): McpServerState[] {
    return this.configs.map((config) => {
      const session = this.sessions.get(config.id);
      return {
        id: config.id,
        name: config.name,
        command: [config.command, config.args].filter(Boolean).join(' '),
        enabled: config.enabled,
        status: session?.status ?? 'stopped',
        pid: session?.child?.pid ?? null,
        error: session?.error ?? '',
        restarts: session?.restarts ?? 0,
        tools: session?.tools ?? [],
      };
    });
  }

  upsert(input: Partial<McpServerConfig> & { name: string; command: string }): McpServerConfig {
    const id = input.id || `mcp-${Date.now().toString(36)}`;
    const existing = this.configs.find((item) => item.id === id);
    const config: McpServerConfig = {
      id,
      name: input.name,
      command: input.command,
      args: input.args ?? existing?.args ?? '',
      enabled: input.enabled ?? existing?.enabled ?? true,
      token: input.token ?? existing?.token ?? '',
    };
    if (existing) Object.assign(existing, config);
    else this.configs.push(config);
    this.saveConfigs();
    this.emitChanged();
    return config;
  }

  remove(id: string): boolean {
    this.stop(id);
    const before = this.configs.length;
    this.configs = this.configs.filter((item) => item.id !== id);
    if (this.configs.length === before) return false;
    this.saveConfigs();
    this.emitChanged();
    return true;
  }

  setEnabled(id: string, enabled: boolean): McpServerState | null {
    const config = this.configs.find((item) => item.id === id);
    if (!config) return null;
    config.enabled = Boolean(enabled);
    this.saveConfigs();
    if (config.enabled) void this.start(id);
    else this.stop(id);
    this.emitChanged();
    return this.listStates().find((item) => item.id === id) ?? null;
  }

  setToken(id: string, token: string): boolean {
    const config = this.configs.find((item) => item.id === id);
    if (!config) return false;
    config.token = token;
    this.saveConfigs();
    return true;
  }

  /* ── 会话生命周期 ── */

  async start(id: string): Promise<McpServerState | null> {
    const config = this.configs.find((item) => item.id === id);
    if (!config) return null;
    if (!config.command) {
      this.ensureSession(config).error = '未填写启动命令';
      this.ensureSession(config).status = 'error';
      return this.listStates().find((item) => item.id === id) ?? null;
    }

    const existing = this.sessions.get(id);
    if (existing && (existing.status === 'ready' || existing.status === 'starting')) {
      return this.listStates().find((item) => item.id === id) ?? null;
    }

    const session = this.ensureSession(config);
    session.deliberateStop = false;
    session.status = 'starting';
    session.error = '';
    session.buffer = '';
    this.emitChanged();

    try {
      this.spawnSession(session);
      await this.handshake(session);
      session.status = 'ready';
      session.restarts = 0;
    } catch (err) {
      session.status = 'error';
      session.error = (err as Error).message;
      this.killChild(session);
    }
    this.emitChanged();
    return this.listStates().find((item) => item.id === id) ?? null;
  }

  stop(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.deliberateStop = true;
    this.killChild(session);
    session.status = 'stopped';
    session.tools = [];
    this.emitChanged();
  }

  async restart(id: string): Promise<McpServerState | null> {
    this.stop(id);
    return this.start(id);
  }

  /** 应用启动时拉起所有已启用服务 */
  async startEnabled(): Promise<void> {
    await Promise.all(
      this.configs.filter((item) => item.enabled && item.command).map((item) => this.start(item.id)),
    );
  }

  shutdownAll(): void {
    for (const id of this.sessions.keys()) this.stop(id);
  }

  /* ── 工具 ── */

  tools(id: string): McpToolInfo[] {
    return this.sessions.get(id)?.tools ?? [];
  }

  /** 全部就绪服务的工具，带服务前缀，供 Agent 注入 */
  allTools(): { serverId: string; serverName: string; tool: McpToolInfo }[] {
    const out: { serverId: string; serverName: string; tool: McpToolInfo }[] = [];
    for (const session of this.sessions.values()) {
      if (session.status !== 'ready') continue;
      for (const tool of session.tools) {
        out.push({ serverId: session.config.id, serverName: session.config.name, tool });
      }
    }
    return out;
  }

  async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const session = this.sessions.get(serverId);
    if (!session || session.status !== 'ready') throw new Error('服务未就绪');
    const res = await this.request(session, 'tools/call', { name: toolName, arguments: args }, CALL_TIMEOUT);
    if (res?.error) throw new Error(res.error.message || JSON.stringify(res.error));
    return res?.result ?? null;
  }

  onChange(listener: () => void): () => void {
    this.events.on('changed', listener);
    return () => this.events.off('changed', listener);
  }

  /* ── 内部 ── */

  private readConfigs(): McpServerConfig[] {
    try {
      if (!fs.existsSync(this.serversFile)) return [];
      const list = JSON.parse(fs.readFileSync(this.serversFile, 'utf8')) as McpServerConfig[];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  private saveConfigs(): void {
    writeJsonAtomic(this.serversFile, this.configs);
  }

  private ensureSession(config: McpServerConfig): Session {
    let session = this.sessions.get(config.id);
    if (!session) {
      session = {
        config,
        child: null,
        status: 'stopped',
        error: '',
        tools: [],
        restarts: 0,
        buffer: '',
        nextId: 1,
        pending: new Map(),
        deliberateStop: false,
      };
      this.sessions.set(config.id, session);
    }
    session.config = config;
    return session;
  }

  private spawnSession(session: Session): void {
    const { command, args, token } = session.config;
    const child = spawn(command, tokenizeArgs(args), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: token ? { ...process.env, MCODE_MCP_TOKEN: token } : process.env,
    });

    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(session, chunk));
    child.stderr?.on('data', (chunk: Buffer) => this.logTrace(session.config.id, chunk.toString('utf8')));
    child.on('error', (err) => {
      if (session.child !== child) return;
      session.error = err.message;
      session.status = 'error';
      this.emitChanged();
    });
    child.on('close', (code) => {
      // 旧进程退出的迟到事件：会话已被重启或主动停止取代，不能回写状态
      if (session.child !== child || session.deliberateStop) return;
      session.child = null;
      session.status = 'error';
      session.error = `进程退出（code=${code ?? 'null'}）`;
      this.emitChanged();
      if (session.restarts < MAX_RESTARTS) {
        session.restarts += 1;
        const delay = 600 * session.restarts;
        setTimeout(() => {
          if (session.deliberateStop) return;
          void this.start(session.config.id);
        }, delay);
      }
    });

    session.child = child;
  }

  private killChild(session: Session): void {
    for (const resolver of session.pending.values()) resolver({ error: { message: '会话已关闭' } });
    session.pending.clear();
    try {
      session.child?.kill();
    } catch {
      /* 忽略退出失败 */
    }
    session.child = null;
  }

  private onStdout(session: Session, chunk: Buffer): void {
    session.buffer += chunk.toString('utf8');
    let index = session.buffer.indexOf('\n');
    while (index >= 0) {
      const line = session.buffer.slice(0, index).trim();
      session.buffer = session.buffer.slice(index + 1);
      if (line) this.onMessage(session, line);
      index = session.buffer.indexOf('\n');
    }
  }

  private onMessage(session: Session, line: string): void {
    let msg: any = null;
    try {
      msg = JSON.parse(line);
    } catch {
      this.logTrace(session.config.id, line + '\n');
      return;
    }
    if (typeof msg?.id === 'number') {
      const resolver = session.pending.get(msg.id);
      if (resolver) {
        session.pending.delete(msg.id);
        resolver(msg);
      }
    }
  }

  private request(session: Session, method: string, params: unknown, timeout = INIT_TIMEOUT): Promise<any> {
    return new Promise((resolve) => {
      const child = session.child;
      if (!child || child.killed || !child.stdin?.writable) {
        resolve({ error: { message: '会话不可用' } });
        return;
      }
      const id = session.nextId++;
      session.pending.set(id, resolve);
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        session.pending.delete(id);
        resolve({ error: { message: (err as Error).message } });
        return;
      }
      setTimeout(() => {
        if (session.pending.has(id)) {
          session.pending.delete(id);
          resolve({ error: { message: `调用超时（${method}）` } });
        }
      }, timeout);
    });
  }

  private async handshake(session: Session): Promise<void> {
    const init = await this.request(session, 'initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'mcodex-studio', version: '0.48.0' },
    });
    if (init?.error) throw new Error('initialize 失败：' + (init.error.message || JSON.stringify(init.error)));

    session.child?.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const list = await this.request(session, 'tools/list', {});
    if (list?.error) throw new Error('tools/list 失败：' + (list.error.message || JSON.stringify(list.error)));
    const tools = Array.isArray(list?.result?.tools) ? list.result.tools : [];
    session.tools = tools.map((tool: any) => ({
      name: String(tool?.name ?? ''),
      description: String(tool?.description ?? ''),
      inputSchema: tool?.inputSchema ?? { type: 'object', properties: {} },
    }));
  }

  private logTrace(id: string, text: string): void {
    try {
      fs.mkdirSync(this.traceDir, { recursive: true });
      fs.appendFileSync(path.join(this.traceDir, `mcp-${id}.log`), text);
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  private emitChanged(): void {
    this.events.emit('changed');
  }
}
