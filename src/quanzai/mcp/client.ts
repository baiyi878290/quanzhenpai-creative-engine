/**
 * MCP 客户端（stdio + JSON-RPC 2.0，只覆盖 tools）
 *
 * 握手顺序固定：initialize（带协议版本与 clientInfo）→ notifications/initialized →
 * 才能 tools/list、tools/call。所有请求都有超时，对端退出会把未完成的请求全部判失败（不吊死）。
 *
 * 约定：错误一律带回原文（JSON-RPC error.message 或进程 stderr），不美化、不吞。
 */
import { createStdioTransport, type LineTransport } from './transport.js';
import type { JsonRpcError, McpServerConfig, McpTool } from './types.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface McpClientOptions extends Partial<McpServerConfig> {
  id: string;
  /** 注入传输（门禁用）；给了就不再 spawn */
  transport?: LineTransport;
  clientVersion?: string;
}

export interface McpStartResult {
  ok: boolean;
  serverInfo?: { name: string; version: string };
  protocolVersion?: string;
  error?: string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpClient {
  private readonly transport: LineTransport;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private exitReason: string | null = null;
  private started = false;

  constructor(private readonly opts: McpClientOptions) {
    this.transport =
      opts.transport ??
      createStdioTransport({
        command: String(opts.command ?? ''),
        args: opts.args,
        env: opts.env,
        cwd: opts.cwd,
      });
    this.transport.onData((line) => this.handleLine(line));
    this.transport.onExit((code, stderr) => {
      this.exitReason = `MCP 服务 ${this.opts.id} 已退出（code=${code ?? 'null'}）${stderr ? `：${stderr.slice(-500)}` : ''}`;
      this.failAll(this.exitReason);
    });
  }

  get id(): string {
    return this.opts.id;
  }

  private failAll(reason: string): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // 非 JSON 的输出（很多服务会往 stdout 打日志）直接忽略，不影响协议
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = message.error as JsonRpcError;
      pending.reject(new Error(`${error.message}${error.code ? `（code ${error.code}）` : ''}`));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  private request(method: string, params: Record<string, unknown> | undefined, timeoutMs: number): Promise<unknown> {
    if (this.exitReason) return Promise.reject(new Error(this.exitReason));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时：${method}（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.transport.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  /** 握手：失败时把原因原样带回，交给上层决定是否禁用这台服务 */
  async start(): Promise<McpStartResult> {
    if (this.started) return { ok: true };
    const timeoutMs = this.opts.timeoutMs ?? 15000;
    try {
      const result = (await this.request(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          clientInfo: { name: 'quanzai', version: this.opts.clientVersion ?? '0.1.0' },
        },
        timeoutMs,
      )) as Record<string, unknown>;
      this.started = true;
      this.notify('notifications/initialized');
      const info = (result.serverInfo ?? {}) as Record<string, unknown>;
      return {
        ok: true,
        protocolVersion: typeof result.protocolVersion === 'string' ? result.protocolVersion : undefined,
        serverInfo: {
          name: String(info.name ?? this.opts.id),
          version: String(info.version ?? ''),
        },
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  async listTools(): Promise<{ ok: true; tools: McpTool[] } | { ok: false; error: string }> {
    const timeoutMs = this.opts.timeoutMs ?? 15000;
    try {
      const result = (await this.request('tools/list', {}, timeoutMs)) as { tools?: unknown };
      const raw = Array.isArray(result.tools) ? result.tools : [];
      const tools: McpTool[] = [];
      for (const item of raw) {
        const tool = (item ?? {}) as Record<string, unknown>;
        const name = String(tool.name ?? '').trim();
        if (!name) continue;
        const schema = tool.inputSchema;
        tools.push({
          name,
          description: String(tool.description ?? ''),
          inputSchema:
            schema && typeof schema === 'object' && !Array.isArray(schema)
              ? (schema as Record<string, unknown>)
              : { type: 'object', properties: {} },
        });
      }
      return { ok: true, tools };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** 调工具：把 MCP 的 content[] 拼成纯文本，isError 照实标记 */
  async callTool(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string; isError: boolean }> {
    const timeoutMs = this.opts.timeoutMs ?? 20000;
    try {
      const result = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as Record<string, unknown>;
      const content = Array.isArray(result.content) ? result.content : [];
      const parts: string[] = [];
      for (const item of content) {
        const block = (item ?? {}) as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block.type) parts.push(`[${String(block.type)} 内容已省略]`);
      }
      const text = parts.join('\n').trim() || '（MCP 工具没有返回文本内容）';
      const isError = result.isError === true;
      return { ok: !isError, text, isError };
    } catch (err) {
      return { ok: false, text: (err as Error).message, isError: true };
    }
  }

  close(): void {
    this.failAll('MCP 客户端已关闭');
    this.transport.close();
  }
}
