/** 插件清单 v1：全崽只认这一种格式，校验不过一律不加载 */

export interface QzPluginToolDecl {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/** 插件命令：点一下就发的那段预设提示词（P3 起支持） */
export interface QzPluginCommandDecl {
  id: string;
  title: string;
  /** 触发后填进输入框并发送的文本 */
  prompt: string;
}

export interface QzPluginPermissions {
  /** none：不把工作区路径交给插件；workspace：允许读取工作区（由插件自行遵守） */
  fs?: 'none' | 'workspace';
  shell?: boolean;
  net?: string[];
}

export interface QzPluginManifest {
  schema: 'qz-plugin/1';
  id: string;
  name: string;
  version: string;
  description?: string;
  engines?: { quanzai?: string };
  main?: string;
  capabilities?: { tools?: QzPluginToolDecl[]; commands?: QzPluginCommandDecl[] };
  permissions?: QzPluginPermissions;
}

export const PLUGIN_SCHEMA = 'qz-plugin/1';
const MAX_TOOLS = 50;
const MAX_COMMANDS = 20;

export interface ManifestCheck {
  ok: boolean;
  manifest?: QzPluginManifest;
  errors: string[];
}

function parseVersion(value: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

/** 只支持 >= > <= < = ^ ~ * 与 || 组合；解析不了的区间按不满足处理，不猜 */
export function satisfiesEngine(range: string | undefined, version: string): boolean {
  const raw = (range ?? '').trim();
  if (!raw || raw === '*') return true;
  const target = parseVersion(version);
  if (!target) return false;
  for (const part of raw.split('||')) {
    const token = part.trim();
    if (!token) continue;
    const m = /^(>=|<=|>|<|=|\^|~)?\s*v?(\d+\.\d+\.\d+)$/.exec(token);
    if (!m) continue;
    const op = m[1] ?? '=';
    const bound = parseVersion(m[2]);
    if (!bound) continue;
    const c = compare(target, bound);
    if (op === '>=' && c >= 0) return true;
    if (op === '>' && c > 0) return true;
    if (op === '<=' && c <= 0) return true;
    if (op === '<' && c < 0) return true;
    if (op === '=' && c === 0) return true;
    if (op === '^' && c >= 0 && target[0] === bound[0]) return true;
    if (op === '~' && c >= 0 && target[0] === bound[0] && target[1] === bound[1]) return true;
  }
  return false;
}

export function validateManifest(raw: unknown): ManifestCheck {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['清单必须是 JSON 对象'] };
  const data = raw as Record<string, unknown>;

  if (data.schema !== PLUGIN_SCHEMA) errors.push(`schema 必须是 ${PLUGIN_SCHEMA}`);
  const id = String(data.id ?? '').trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(id)) errors.push('id 只能用小写字母、数字、点、下划线、短横线，且以字母或数字开头');
  const name = String(data.name ?? '').trim();
  if (!name) errors.push('name 不能为空');
  const version = String(data.version ?? '').trim();
  if (!parseVersion(version)) errors.push('version 必须是 x.y.z 形式');

  const main = data.main === undefined ? undefined : String(data.main);
  if (main && (main.startsWith('/') || main.split(/[\\/]/).includes('..'))) {
    errors.push('main 必须是插件目录内的相对路径');
  }

  const capabilities = (data.capabilities ?? {}) as Record<string, unknown>;
  const toolsRaw = capabilities.tools;
  if (toolsRaw !== undefined && !Array.isArray(toolsRaw)) errors.push('capabilities.tools 必须是数组');
  const tools: QzPluginToolDecl[] = [];
  if (Array.isArray(toolsRaw)) {
    if (toolsRaw.length > MAX_TOOLS) errors.push(`工具数量不能超过 ${MAX_TOOLS} 个`);
    const seen = new Set<string>();
    toolsRaw.forEach((item, index) => {
      const tool = (item ?? {}) as Record<string, unknown>;
      const toolName = String(tool.name ?? '').trim();
      if (!/^[a-z][a-z0-9_]*$/.test(toolName)) errors.push(`第 ${index + 1} 个工具的 name 只能用小写字母、数字、下划线，且以字母开头`);
      else if (seen.has(toolName)) errors.push(`工具名重复：${toolName}`);
      else seen.add(toolName);
      if (!String(tool.description ?? '').trim()) errors.push(`工具 ${toolName || index + 1} 缺少 description`);
      const params = tool.parameters;
      const okParams = params && typeof params === 'object' && !Array.isArray(params) && (params as Record<string, unknown>).type === 'object';
      if (!okParams) errors.push(`工具 ${toolName || index + 1} 的 parameters 必须是 { type: "object" } 形式的 JSON Schema`);
      else tools.push({ name: toolName, description: String(tool.description), parameters: params as Record<string, unknown> });
    });
    if (toolsRaw.length > 0 && !main) errors.push('声明了 tools 就必须提供 main 入口文件');
  }

  // 命令只是「预设提示词」，不执行插件代码，所以不要求 main，但字段必须完整
  const commandsRaw = capabilities.commands;
  const commands: QzPluginCommandDecl[] = [];
  if (commandsRaw !== undefined && !Array.isArray(commandsRaw)) errors.push('capabilities.commands 必须是数组');
  if (Array.isArray(commandsRaw)) {
    if (commandsRaw.length > MAX_COMMANDS) errors.push(`命令数量不能超过 ${MAX_COMMANDS} 个`);
    const seen = new Set<string>();
    commandsRaw.forEach((item, index) => {
      const command = (item ?? {}) as Record<string, unknown>;
      const commandId = String(command.id ?? '').trim();
      const title = String(command.title ?? '').trim();
      const prompt = String(command.prompt ?? '').trim();
      if (!/^[a-z][a-z0-9_-]*$/.test(commandId)) errors.push(`第 ${index + 1} 个命令的 id 只能用小写字母、数字、下划线、短横线，且以字母开头`);
      else if (seen.has(commandId)) errors.push(`命令 id 重复：${commandId}`);
      else seen.add(commandId);
      if (!title) errors.push(`命令 ${commandId || index + 1} 缺少 title`);
      else if (title.length > 40) errors.push(`命令 ${commandId || index + 1} 的 title 不能超过 40 字`);
      if (!prompt) errors.push(`命令 ${commandId || index + 1} 缺少 prompt`);
      else if (prompt.length > 4000) errors.push(`命令 ${commandId || index + 1} 的 prompt 不能超过 4000 字`);
      if (commandId && title && prompt) commands.push({ id: commandId, title, prompt });
    });
  }

  const permissions = (data.permissions ?? {}) as Record<string, unknown>;
  if (permissions.fs !== undefined && permissions.fs !== 'none' && permissions.fs !== 'workspace') {
    errors.push('permissions.fs 只能是 none 或 workspace');
  }
  if (permissions.shell !== undefined && typeof permissions.shell !== 'boolean') errors.push('permissions.shell 必须是布尔值');
  if (permissions.net !== undefined) {
    if (!Array.isArray(permissions.net) || permissions.net.some((v) => typeof v !== 'string')) {
      errors.push('permissions.net 必须是字符串数组');
    }
  }

  if (errors.length) return { ok: false, errors };

  const manifest: QzPluginManifest = {
    schema: PLUGIN_SCHEMA,
    id,
    name,
    version,
    description: data.description === undefined ? undefined : String(data.description),
    engines: (data.engines as { quanzai?: string } | undefined) ?? undefined,
    main,
    capabilities: { tools, commands },
    permissions: {
      fs: (permissions.fs as 'none' | 'workspace' | undefined) ?? 'none',
      shell: permissions.shell === true,
      net: (permissions.net as string[] | undefined) ?? [],
    },
  };
  return { ok: true, manifest, errors: [] };
}
