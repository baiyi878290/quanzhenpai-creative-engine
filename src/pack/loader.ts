import fs from 'node:fs';
import path from 'node:path';

export interface PackRole {
  id: string;
  name: string;
  profession: string;
  lead: boolean;
}

/** 岗位本能：本包 references/instinct-matrix.md 每行一条，七列语义见该文件 §〇 */
export interface PackInstinct {
  id: string;
  name: string;
  /** 出现什么词、什么现象就该找他 */
  trigger: string;
  /** 被叫到默认先交什么 */
  first: string;
  /** P0 阻塞 / P1 主责 / P2 复核 / P3 供料 */
  priority: string;
  /** 交的东西长什么样 */
  norm: string;
  /** 不做什么 */
  boundary: string;
  /** 什么情况下必须停手退回 */
  refuse: string;
  /** 交给谁、交什么 */
  handoff: string;
}

export interface Pack {
  root: string;
  version: string;
  displayName: string;
  roles: PackRole[];
  /** 本能矩阵解析结果；文件缺失或格式不符时为空数组（不抛错，由调用方判空） */
  instincts: PackInstinct[];
  /** 入口分组解析结果；文件缺失（旧版包）时为空数组（不抛错，由调用方判空） */
  entryPoints: PackEntryPoint[];
  hasScripts: boolean;
}

/** 入口分组：本包 references/entry-points.md 每行一条，先定入口再在入口内选岗 */
export interface PackEntryPoint {
  /** 入口代号：E1–E6 */
  code: string;
  /** 入口名：立项 / 剧本 / 视觉 / 分镜·拍摄·表演 / 生成提示 / 审片与成片 */
  name: string;
  /** 入口触发词：用户说这些词就进这个门 */
  keywords: string[];
  /** 入口内岗位 id；顺序即入口内优先序 */
  roleIds: string[];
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
    instincts: loadInstincts(root),
    entryPoints: loadEntryPoints(root),
    hasScripts: fs.existsSync(path.join(root, 'scripts')),
  };
}

/**
 * 解析 references/instinct-matrix.md 的七列表格。
 * 行格式：| `role-id` · 名称 | 触发 | 首产物 | 优先级 | 输出规范 | 边界 | 拒绝条件 | 交接 |
 * 与 scripts/check_translation.py --matrix 的口径保持一致：列数不是 8 的行直接跳过，
 * 宁可少一条也不要造出一条字段错位的假数据。
 */
export function loadInstincts(root: string): PackInstinct[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'references', 'instinct-matrix.md'), 'utf8');
  } catch {
    return [];
  }
  const row = /^\|\s*`([a-z0-9][a-z0-9-]*)`\s*·\s*([^|]+)\|/;
  const out: PackInstinct[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = row.exec(trimmed);
    if (!m) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length !== 8) continue;
    out.push({
      id: m[1],
      name: m[2].trim(),
      trigger: cells[1],
      first: cells[2],
      priority: cells[3],
      norm: cells[4],
      boundary: cells[5],
      refuse: cells[6],
      handoff: cells[7],
    });
  }
  return out;
}

/**
 * 解析 references/entry-points.md 的入口机器块。
 * 行格式：E1|入口名|触发词（、分隔）|岗位id（, 分隔）
 * 优先取 ```entries 围起来的块；旧包没标语言标记时按「含 E1| 的行」全文兜底。
 * 文件不存在（旧版包）返回空数组，不抛错。
 */
export function loadEntryPoints(root: string): PackEntryPoint[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'references', 'entry-points.md'), 'utf8');
  } catch {
    return [];
  }
  const row = /^(E\d+)\|([^|]*)\|([^|]*)\|([^|]*)$/;
  const pick = (body: string): string[] =>
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => row.test(line));
  const blocks = [...text.matchAll(/```(?:entries)?[ \t]*\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  let rows = blocks.flatMap(pick);
  if (!rows.length) rows = pick(text);

  const out: PackEntryPoint[] = [];
  for (const line of rows) {
    const m = row.exec(line);
    if (!m) continue;
    const code = m[1].trim();
    if (out.some((entry) => entry.code === code)) continue; // 重复代号只认第一条
    out.push({
      code,
      name: m[2].trim(),
      keywords: m[3]
        .split(/[、，,]/)
        .map((word) => word.trim())
        .filter(Boolean),
      roleIds: m[4]
        .split(/[,，]/)
        .map((id) => id.trim())
        .filter(Boolean),
    });
  }
  return out;
}

/** 按岗位 id 取本能；没有该岗返回 undefined */
export function instinctOf(pack: Pack, id: string): PackInstinct | undefined {
  return pack.instincts.find((item) => item.id === id);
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
