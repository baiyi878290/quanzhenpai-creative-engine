/**
 * MCP 服务器配置与生命周期
 *
 * 配置文件是 userData/mcp.json：`{ "servers": [ { id, command, args, env, cwd, timeoutMs, disabled } ] }`。
 * 一台服务配错不影响其它：坏配置跳过并记下原因，启动失败标 error 并带原文。
 *
 * 生命周期与插件一致：改完配置调用 reload() 重建客户端并取工具；退出时 dispose()。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '../../tools/types.js';
import { McpClient, type McpClientOptions } from './client.js';
import { mcpTools, type McpBinding } from './tools.js';
import type { McpServerConfig, McpServerState } from './types.js';

export interface McpStoreOptions {
  configFile: string;
  clientVersion?: string;
  /** 门禁注入假客户端用 */
  createClient?: (cfg: McpClientOptions) => McpClient;
}

export interface McpValidation {
  servers: McpServerConfig[];
  errors: string[];
}

/** 配置校验：坏的那台跳过，不整体失败 */
export function validateMcpConfig(raw: unknown): McpValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { servers: [], errors: ['mcp.json 必须是 JSON 对象'] };
  const list = (raw as Record<string, unknown>).servers;
  if (!Array.isArray(list)) return { servers: [], errors: ['servers 必须是数组'] };

  const servers: McpServerConfig[] = [];
  const seen = new Set<string>();
  list.forEach((item, index) => {
    const entry = (item ?? {}) as Record<string, unknown>;
    const label = String(entry.id ?? `#${index + 1}`);
    const id = String(entry.id ?? '').trim();
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(id)) {
      errors.push(`${label} 的 id 只能用小写字母、数字、下划线、短横线，且以字母或数字开头`);
      return;
    }
    if (seen.has(id)) {
      errors.push(`服务器 id 重复：${id}`);
      return;
    }
    const command = String(entry.command ?? '').trim();
    if (!command) {
      errors.push(`${label} 缺少 command`);
      return;
    }
    const args = entry.args === undefined ? [] : entry.args;
    if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) {
      errors.push(`${label} 的 args 必须是字符串数组`);
      return;
    }
    let env: Record<string, string> | undefined;
    if (entry.env !== undefined) {
      if (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env)) {
        errors.push(`${label} 的 env 必须是字符串映射`);
        return;
      }
      env = {};
      for (const [key, value] of Object.entries(entry.env as Record<string, unknown>)) {
        if (typeof value !== 'string') {
          errors.push(`${label} 的 env.${key} 必须是字符串`);
          return;
        }
        env[key] = value;
      }
    }
    if (entry.timeoutMs !== undefined && (!Number.isFinite(Number(entry.timeoutMs)) || Number(entry.timeoutMs) <= 0)) {
      errors.push(`${label} 的 timeoutMs 必须是正数`);
      return;
    }
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') {
      errors.push(`${label} 的 disabled 必须是布尔值`);
      return;
    }
    seen.add(id);
    servers.push({
      id,
      command,
      args: args as string[],
      env,
      cwd: entry.cwd === undefined ? undefined : String(entry.cwd),
      timeoutMs: entry.timeoutMs === undefined ? undefined : Number(entry.timeoutMs),
      disabled: entry.disabled === true,
    });
  });

  return { servers, errors };
}

export class McpStore {
  private clients = new Map<string, McpClient>();
  private serverStates: McpServerState[] = [];
  private currentTools: AgentTool[] = [];

  constructor(private readonly opts: McpStoreOptions) {}

  get configFile(): string {
    return this.opts.configFile;
  }

  readConfig(): McpValidation & { rawErrors: string[] } {
    if (!fs.existsSync(this.opts.configFile)) return { servers: [], errors: [], rawErrors: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(this.opts.configFile, 'utf8')) as unknown;
      const checked = validateMcpConfig(raw);
      return { ...checked, rawErrors: [] };
    } catch (err) {
      return { servers: [], errors: [], rawErrors: [`mcp.json 不是合法 JSON：${(err as Error).message}`] };
    }
  }

  /** 首次使用时写一份空配置，让用户知道该改哪个文件 */
  ensureConfig(): void {
    if (fs.existsSync(this.opts.configFile)) return;
    fs.mkdirSync(path.dirname(this.opts.configFile), { recursive: true });
    fs.writeFileSync(
      this.opts.configFile,
      `${JSON.stringify({ servers: [{ id: 'example', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'], disabled: true }] }, null, 2)}\n`,
      'utf8',
    );
  }

  states(): McpServerState[] {
    return this.serverStates;
  }

  tools(): AgentTool[] {
    return this.currentTools;
  }

  /** 重建所有客户端；返回每台服务的状态与汇总后的工具 */
  async reload(reservedNames?: Set<string>): Promise<{ servers: McpServerState[]; tools: AgentTool[]; errors: string[]; skipped: string[] }> {
    this.dispose();
    const checked = this.readConfig();
    const errors = [...checked.rawErrors, ...checked.errors];
    const bindings: McpBinding[] = [];
    const states: McpServerState[] = [];

    for (const cfg of checked.servers) {
      if (cfg.disabled) {
        states.push({ id: cfg.id, command: cfg.command, disabled: true, status: 'stopped', tools: [] });
        continue;
      }
      const options: McpClientOptions = {
        id: cfg.id,
        command: cfg.command,
        args: cfg.args,
        env: cfg.env,
        cwd: cfg.cwd,
        timeoutMs: cfg.timeoutMs,
        clientVersion: this.opts.clientVersion,
      };
      const client = this.opts.createClient ? this.opts.createClient(options) : new McpClient(options);
      const started = await client.start();
      if (!started.ok) {
        client.close();
        states.push({ id: cfg.id, command: cfg.command, disabled: false, status: 'error', tools: [], error: started.error });
        continue;
      }
      const listed = await client.listTools();
      if (!listed.ok) {
        client.close();
        states.push({ id: cfg.id, command: cfg.command, disabled: false, status: 'error', tools: [], error: listed.error, serverInfo: started.serverInfo });
        continue;
      }
      this.clients.set(cfg.id, client);
      states.push({
        id: cfg.id,
        command: cfg.command,
        disabled: false,
        status: 'ready',
        tools: listed.tools,
        serverInfo: started.serverInfo,
      });
      bindings.push({ id: cfg.id, client, tools: listed.tools });
    }

    const mapped = mcpTools(bindings, { reservedNames });
    this.serverStates = states;
    this.currentTools = mapped.tools;
    return { servers: states, tools: mapped.tools, errors, skipped: mapped.skipped };
  }

  dispose(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
    this.currentTools = [];
  }
}
