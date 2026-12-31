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
  /** 岗→判据/门禁映射（II-1）；文件缺失（旧版包）时为空数组（不抛错，由调用方判空） */
  instinctIndex: PackInstinctIndexRow[];
  /** 入口前置判定（PC-1）；文件缺失（旧版包）时为空数组（不抛错，由调用方判空） */
  entryPrecheck: PackEntryPrecheck[];
  /** 引擎能力→岗位索引（EC-1）；文件缺失（旧版包）时为空数组（不抛错，由调用方判空） */
  engineCapabilities: PackEngineCapability[];
  hasScripts: boolean;
}

/**
 * 引擎能力索引：本包 references/engine-capability-index.md（EC-1）每行一条。
 * 回答「用户说这件事，要动引擎的哪个工具、该谁动、动之前缺什么、失败退给谁」。
 * 与 IM-1 分开：IM-1 只判「该谁接」，EC-1 才判「用引擎的哪个能力」。
 */
export interface PackEngineCapability {
  /** 能力 id：EC-01 起 */
  id: string;
  /** 能力名（用户会怎么说这件事） */
  name: string;
  /** 触发词：出现这些词就走这条能力 */
  triggers: string[];
  /** 引擎工具名，多个以 / 分隔；必须是 src/tools 下真实存在的工具 */
  tools: string[];
  /** 主责岗位 id，与 agents/*.md 同名 */
  roleId: string;
  /** 协作岗位 id；`—` 记为空 */
  partners: string[];
  /** 调用前置条件（不满足不许调） */
  precheck: string;
  /** 失败时交给谁、做什么 */
  fallback: string;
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

/**
 * 岗位判据索引：本包 references/instinct-index.md（II-1）每行一条。
 * 与 IM-1 分开是刻意的——IM-1 的解析器把列数写死为 8，加列会整行静默丢弃，新维度另开文件。
 */
export interface PackInstinctIndexRow {
  /** 岗位 id，与 identities / agents/*.md 同名 */
  roleId: string;
  /** 岗位名 */
  name: string;
  /** 所属入口代号：E1–E6 */
  entry: string;
  /** 该岗引用的判据 id；`—` 记为无 */
  judgeIds: string[];
  /** 取判据前必须先答的前置判定（PC-1 代号，原样保留文本，如 PC1–PC7（全量）） */
  precheck: string;
  /** 交付前必须跑的脚本；`—` 或无值时记 null */
  gateScript: string | null;
}

/** 入口前置判定：本包 references/entry-precheck.md（PC-1）机器块每行一条 */
export interface PackEntryPrecheck {
  /** 代号：PC1–PC7 */
  code: string;
  /** 工况名：日外 / 阴天漫射 / 室内人工 / 夜 / 画幅 */
  name: string;
  /** 识别特征：答得出就说明工况已定 */
  sign: string;
  /** 该工况下需降级或需改用的判据 id；`—` 记为无 */
  judgeIds: string[];
}

/** `JR-01-04, JR-02-01` / `—` → id 数组；`—` 与空串都算没有 */
function splitIdList(cell: string): string[] {
  return cell
    .split(/[,，]/)
    .map((id) => id.trim())
    .filter((id) => id && id !== '—');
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
    instinctIndex: loadInstinctIndex(root),
    entryPrecheck: loadEntryPrecheck(root),
    engineCapabilities: loadEngineCapabilities(root),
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

/**
 * 解析 references/instinct-index.md（II-1）的七列表格。
 * 行格式：| `role-id` | 名 | 入口 | 主库与查节 | 引用判据ID | 前置判定 | 交前必跑脚本 |
 * 与 IM-1 分文件是刻意的：IM-1 的解析器把列数写死为 8，并列会整行静默丢弃，
 * 新维度一律另开文件（见该文件开头说明）。列数不是 7 的行直接跳过，
 * 文件缺失或整表解析不出时返回空数组，不抛错。
 */
export function loadInstinctIndex(root: string): PackInstinctIndexRow[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'references', 'instinct-index.md'), 'utf8');
  } catch {
    return [];
  }
  const out: PackInstinctIndexRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length !== 7) continue;
    const roleId = cells[0].replace(/`/g, '').trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(roleId)) continue; // 表头与分隔行在这里被挡掉
    if (out.some((row) => row.roleId === roleId)) continue; // 重复岗位只认第一条
    out.push({
      roleId,
      name: cells[1],
      entry: cells[2],
      judgeIds: splitIdList(cells[4]),
      precheck: cells[5],
      gateScript: cells[6] && cells[6] !== '—' ? cells[6] : null,
    });
  }
  return out;
}

/**
 * 解析 references/entry-precheck.md（PC-1）的机器块。
 * 行格式：PC1|工况名|识别特征|判据id（, 分隔，空写 —）
 * 优先取代码块内的行；没有代码块时按「含 PC1| 的行」全文兜底。文件缺失返回空数组，不抛错。
 */
export function loadEntryPrecheck(root: string): PackEntryPrecheck[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'references', 'entry-precheck.md'), 'utf8');
  } catch {
    return [];
  }
  const row = /^(PC\d+)\|([^|]*)\|([^|]*)\|([^|]*)$/;
  const pick = (body: string): string[] =>
    body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => row.test(line));
  const blocks = [...text.matchAll(/```[a-z0-9]*[ \t]*\r?\n([\s\S]*?)```/gi)].map((m) => m[1]);
  let rows = blocks.flatMap(pick);
  if (!rows.length) rows = pick(text);

  const out: PackEntryPrecheck[] = [];
  for (const line of rows) {
    const m = row.exec(line);
    if (!m) continue;
    const code = m[1].trim();
    if (out.some((item) => item.code === code)) continue; // 重复代号只认第一条
    out.push({
      code,
      name: m[2].trim(),
      sign: m[3].trim(),
      judgeIds: splitIdList(m[4]),
    });
  }
  return out;
}

/** 按岗位 id 取本能；没有该岗返回 undefined */
export function instinctOf(pack: Pack, id: string): PackInstinct | undefined {
  return pack.instincts.find((item) => item.id === id);
}

/**
 * 解析 references/engine-capability-index.md（EC-1）的八列能力表。
 * 行格式：| `EC-01` | 能力名 | 触发词 | 工具1 / 工具2 | 主责岗位 | 协作岗位 | 调用前置 | 失败退回 |
 * 口径与 loadInstincts 一致：列数不是 8 的行直接跳过——宁可少一条，也不要造出错位的假数据。
 * 文件缺失返回空数组，不抛错（旧版包兼容）。
 */
export function loadEngineCapabilities(root: string): PackEngineCapability[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'references', 'engine-capability-index.md'), 'utf8');
  } catch {
    return [];
  }
  const row = /^\|\s*`(EC-\d+)`\s*\|/;
  const out: PackEngineCapability[] = [];
  const splitList = (cell: string): string[] =>
    cell
      .split('/')
      .map((s) =>
        s
          .replace(/`/g, '')
          // EC-1 里工具后常带动作说明，如 `studio_action`（`project.list`）→ 只取工具名
          .replace(/[（(][^）)]*[）)]/g, '')
          .trim(),
      )
      .filter((s) => s && s !== '—' && /^[a-z][a-z0-9_]*$/.test(s));
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const m = row.exec(trimmed);
    if (!m) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.length !== 8) continue;
    const id = m[1];
    if (out.some((item) => item.id === id)) continue; // 重号只认第一条
    out.push({
      id,
      name: cells[1],
      triggers: cells[2].split(/[、,，]/).map((s) => s.trim()).filter(Boolean),
      tools: splitList(cells[3]),
      roleId: cells[4].replace(/`/g, '').trim(),
      partners: splitList(cells[5]),
      precheck: cells[6],
      fallback: cells[7],
    });
  }
  return out;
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
