import fs from 'node:fs';
import path from 'node:path';

export interface PackRole {
  id: string;
  name: string;
  profession: string;
  lead: boolean;
}

export interface Pack {
  root: string;
  version: string;
  displayName: string;
  roles: PackRole[];
  hasScripts: boolean;
}

interface PluginMeta {
  name?: string;
  version?: string;
  displayName?: { zh?: string; en?: string };
  members?: Array<{
    id?: string;
    name?: { zh?: string };
    profession?: { zh?: string };
    role?: string;
  }>;
}

function readJson(file: string): PluginMeta | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as PluginMeta;
  } catch {
    return null;
  }
}

/** 读取专家包元信息；目录不是合规的包时返回 null */
export function loadPack(dir: string): Pack | null {
  const root = path.resolve(dir);
  const meta = readJson(path.join(root, '.codebuddy-plugin', 'plugin.json'));
  if (!meta) return null;

  const roles: PackRole[] = (meta.members ?? [])
    .filter((m) => typeof m.id === 'string' && m.id)
    .map((m) => ({
      id: m.id as string,
      name: m.name?.zh ?? (m.id as string),
      profession: m.profession?.zh ?? '',
      lead: m.role === 'lead',
    }));

  return {
    root,
    version: String(meta.version ?? ''),
    displayName: meta.displayName?.zh ?? meta.name ?? 'expert-pack',
    roles,
    hasScripts: fs.existsSync(path.join(root, 'scripts')),
  };
}

export function roleFile(pack: Pack, id: string): string | null {
  const file = path.join(pack.root, 'agents', `${id}.md`);
  return fs.existsSync(file) ? file : null;
}

/** 读取角色定义正文（去掉 frontmatter），用于注入子 Agent 的系统提示 */
export function readRoleBody(pack: Pack, id: string, maxChars = 6000): string | null {
  const file = roleFile(pack, id);
  if (!file) return null;
  const raw = fs.readFileSync(file, 'utf8').replace(/^---[\s\S]*?\r?\n---\r?\n/, '');
  return raw.length > maxChars ? `${raw.slice(0, maxChars)}\n...(角色定义已截断)` : raw;
}

export function roleSummary(pack: Pack): string {
  return pack.roles
    .map((r) => `${r.id}\t${r.name}\t${r.profession}${r.lead ? '\t(主理人)' : ''}`)
    .join('\n');
}

/** 把相对路径限制在包内，越界直接报错 */
export function resolvePackPath(pack: Pack, rel: string): string {
  const abs = path.resolve(pack.root, rel);
  const toRoot = path.relative(pack.root, abs);
  if (toRoot.startsWith('..') || path.isAbsolute(toRoot)) {
    throw new Error(`路径超出专家包：${rel}`);
  }
  return abs;
}
