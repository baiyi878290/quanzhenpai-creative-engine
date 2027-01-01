/**
 * 结构化写入：字段级 patch + 快照回滚
 *
 * 为什么不提供「整段重写 board.json」：模型一旦整段覆盖，用户手工调过的台词、
 * 已生成的分镜图路径、自定义字段全部丢失，而且事后无法判断是哪一轮弄丢的。
 * 这里只允许按镜号/节点 id 改白名单里的字段，写入前把原文件快照到
 * <项目>/.trae/snapshots/<时间戳>-<文件名>，返回句柄，随时可回滚。
 *
 * 写入用「读-改-原子写」（tmp + rename）：中途崩溃不会留下半截 JSON。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool, ToolContext } from './types.js';

const SNAPSHOT_REL = path.join('.trae', 'snapshots');

/** 分镜表允许改的字段：与 actions.ts 的 normalizeShot 完全对齐，不新增字段 */
const BOARD_FIELDS = new Set(['no', 'scene', 'shotSize', 'camera', 'seconds', 'visual', 'dialogue', 'prompt', 'image']);
const BOARD_NUMBER_FIELDS = new Set(['no', 'seconds']);

/** 画布节点允许改的字段：x/y/尺寸/层级/标题/参数/可见性；type 不在其中（改类型等于换节点） */
const CANVAS_FIELDS = new Set(['x', 'y', 'w', 'h', 'z', 'title', 'params', 'visible', 'ratio', 'group']);
const CANVAS_NUMBER_FIELDS = new Set(['x', 'y', 'w', 'h', 'z']);

interface SnapshotRef {
  /** 相对项目根的回滚句柄，如 .trae/snapshots/1700000000000-board.json */
  handle: string;
  abs: string;
  bytes: number;
}

function stamp(): string {
  return `${Date.now()}${String(crypto.randomInt(100, 999))}`;
}

/** 快照：先把原文件原样复制一份，再动正式文件（顺序不能反） */
function takeSnapshot(root: string, fileName: string, body: string): SnapshotRef {
  const dir = path.join(root, SNAPSHOT_REL);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${stamp()}-${fileName}`;
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, body, 'utf8');
  return { handle: `${SNAPSHOT_REL.replace(/\\/g, '/')}/${name}`, abs, bytes: Buffer.byteLength(body, 'utf8') };
}

/** 原子写：同目录 tmp 再 rename，避免写到一半崩溃留下坏 JSON */
function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function readText(file: string): { text?: string; error?: string } {
  if (!fs.existsSync(file)) return { error: `${path.basename(file)} 不存在` };
  try {
    return { text: fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') };
  } catch (err) {
    return { error: `读取失败：${(err as Error).message}` };
  }
}

function parseJson(text: string, file: string): { value?: unknown; error?: string } {
  try {
    return { value: JSON.parse(text) };
  } catch (err) {
    return { error: `${file} 不是合法 JSON：${(err as Error).message}` };
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 字段白名单校验：不认识 / 类型不对的字段直接拒绝，不做「猜你要改什么」 */
function validateFields(
  raw: unknown,
  allowed: Set<string>,
  numbers: Set<string>,
): { fields?: Record<string, unknown>; error?: string } {
  const input = asObject(raw);
  if (!input) return { error: 'fields 必须是对象，例如 {"visual":"新的画面描述"}' };
  const keys = Object.keys(input);
  if (!keys.length) return { error: 'fields 为空：请至少指定一个要改的字段' };
  const rejected = keys.filter((key) => !allowed.has(key));
  if (rejected.length) {
    return { error: `不允许修改字段：${rejected.join('、')}；可改：${[...allowed].join('、')}` };
  }
  const fields: Record<string, unknown> = {};
  for (const key of keys) {
    const value = input[key];
    if (numbers.has(key)) {
      const num = Number(value);
      if (!Number.isFinite(num)) return { error: `字段 ${key} 必须是数字（收到 ${JSON.stringify(value)}）` };
      fields[key] = num;
      continue;
    }
    if (key === 'params') {
      if (!asObject(value)) return { error: 'params 必须是对象，例如 {"prompt":"…"}' };
      fields[key] = { ...(value as Record<string, unknown>) };
      continue;
    }
    if (key === 'visible') {
      if (typeof value !== 'boolean') return { error: 'visible 必须是 true/false' };
      fields[key] = value;
      continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
      return { error: `字段 ${key} 只接受字符串（收到 ${typeof value}）` };
    }
    fields[key] = String(value);
  }
  return { fields };
}

function ok(label: string, data: Record<string, unknown>, limit: number): string {
  const text = JSON.stringify({ ok: true, action: label, ...data }, null, 2);
  return text.length <= limit ? text : `${text.slice(0, limit)}\n...(已截断，原始 ${text.length} 字符)`;
}

/* ── board_patch ── */

export const boardPatchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'board_patch',
      description: [
        '按镜号改 board.json 里的指定字段，其余镜头与其余字段原样保留（不会被整段覆盖）。',
        '什么时候该用：用户说「第 3 镜的画面改成…」「把第 2 镜时长调到 3 秒」这类只动一两处的要求。',
        'shot 是镜号（board.json 里的 no），fields 只允许：',
        'no / scene / shotSize / camera / seconds / visual / dialogue / prompt / image。',
        '写入前会把原文件快照，返回 handle；改错了用 project_rollback 传这个 handle 还原。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          shot: { type: 'number', description: '镜号（从 1 开始，对应 board.json 的 no）' },
          fields: { type: 'object', description: '要改的字段，例如 {"visual":"雨夜街头，全景"}' },
        },
        required: ['shot', 'fields'],
      },
    },
  },
  risk: (args) => `Agent 要改分镜表第 ${Number(args.shot) || '?'} 镜的字段：${Object.keys(asObject(args.fields) ?? {}).join('、')}`,
  async run(args, ctx) {
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能修改分镜表。';
    const file = path.join(ctx.root, 'board.json');
    const read = readText(file);
    if (read.error) return `${read.error}；先用 studio_action 的 board.split 生成分镜表`;
    const parsed = parseJson(read.text!, 'board.json');
    if (parsed.error) return parsed.error;
    if (!Array.isArray(parsed.value)) return 'board.json 结构不对：应为镜头数组';

    const shots = parsed.value as Record<string, any>[];
    const wanted = Number(args.shot);
    if (!Number.isFinite(wanted)) return '缺少 shot（镜号，从 1 开始）';
    let index = shots.findIndex((item) => Number(item?.no) === wanted);
    // 镜号没写全时按数组下标兜底，但只在没找到时用，避免错位改错镜头
    if (index < 0 && wanted >= 1 && wanted <= shots.length) index = wanted - 1;
    if (index < 0) return `找不到第 ${wanted} 镜（当前共 ${shots.length} 镜）`;

    const checked = validateFields(args.fields, BOARD_FIELDS, BOARD_NUMBER_FIELDS);
    if (checked.error) return checked.error;
    const fields = checked.fields!;
    if (fields.seconds !== undefined) {
      // 与 normalizeShot 的夹取保持一致：时长越界会把时间线算崩
      fields.seconds = Math.min(20, Math.max(0.5, Number(fields.seconds)));
    }

    const target = shots[index];
    const before = { ...target };
    const untouchedKeys = Object.keys(target).filter((key) => !(key in fields));
    const snapshot = takeSnapshot(ctx.root, 'board.json', read.text!);

    const next = shots.slice();
    next[index] = { ...target, ...fields };
    const body = JSON.stringify(next, null, 2);
    atomicWrite(file, body);

    return ok('board_patch', {
      file: 'board.json',
      shot: Number(next[index].no) || wanted,
      changed: fields,
      untouchedFields: untouchedKeys,
      untouchedShots: next.length - 1,
      shots: next.length,
      before,
      after: next[index],
      snapshot: snapshot.handle,
      bytes: Buffer.byteLength(body, 'utf8'),
    }, ctx.maxOutput);
  },
};

/* ── canvas_patch ── */

export const canvasPatchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'canvas_patch',
      description: [
        '按节点 id 改 canvas.json 里某个节点的字段，其他节点与其他字段原样保留。',
        '什么时候该用：用户说「把出图节点挪到右边」「改这个节点的标题/提示词参数」这类定点调整。',
        'fields 只允许：x / y / w / h / z / title / params / visible / ratio / group。',
        'params 是合并而不是替换：只覆盖你给的那几个键，未提到的参数保持原值。',
        '写入前快照原文件并返回 handle，可用 project_rollback 还原。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          nodeId: { type: 'string', description: '节点 id（canvas.json 里的 id）' },
          fields: { type: 'object', description: '要改的字段，例如 {"x":420,"title":"主形象"}' },
        },
        required: ['nodeId', 'fields'],
      },
    },
  },
  risk: (args) => `Agent 要改画布节点 ${String(args.nodeId || '?')} 的字段：${Object.keys(asObject(args.fields) ?? {}).join('、')}`,
  async run(args, ctx) {
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能修改画布。';
    const file = path.join(ctx.root, 'canvas.json');
    const read = readText(file);
    if (read.error) return `${read.error}；先在画布页建好节点再来改`;
    const parsed = parseJson(read.text!, 'canvas.json');
    if (parsed.error) return parsed.error;
    const doc = asObject(parsed.value);
    if (!doc || !Array.isArray(doc.nodes)) return 'canvas.json 结构不对：缺少 nodes 数组';

    const nodeId = String(args.nodeId ?? '').trim();
    if (!nodeId) return '缺少 nodeId';
    const nodes = doc.nodes as Record<string, any>[];
    const index = nodes.findIndex((item) => String(item?.id ?? '') === nodeId);
    if (index < 0) return `画布里找不到节点 ${nodeId}（当前 ${nodes.length} 个节点）`;

    const checked = validateFields(args.fields, CANVAS_FIELDS, CANVAS_NUMBER_FIELDS);
    if (checked.error) return checked.error;
    const fields = checked.fields!;

    const target = nodes[index];
    const before = { ...target };
    const untouchedKeys = Object.keys(target).filter((key) => !(key in fields));
    // params 合并：节点参数里往往既有提示词又有机型/尺寸，整块替换等于把用户手调的参数清空
    const mergedParams = fields.params
      ? { ...(asObject(target.params) ?? {}), ...(fields.params as Record<string, unknown>) }
      : target.params;
    const next = nodes.slice();
    next[index] = { ...target, ...fields, ...(fields.params ? { params: mergedParams } : {}) };
    const nextDoc = { ...doc, nodes: next };

    const snapshot = takeSnapshot(ctx.root, 'canvas.json', read.text!);
    const body = JSON.stringify(nextDoc, null, 2);
    atomicWrite(file, body);

    return ok('canvas_patch', {
      file: 'canvas.json',
      nodeId,
      changed: fields,
      untouchedFields: untouchedKeys,
      untouchedNodes: next.length - 1,
      nodes: next.length,
      before,
      after: next[index],
      snapshot: snapshot.handle,
      bytes: Buffer.byteLength(body, 'utf8'),
    }, ctx.maxOutput);
  },
};

/* ── project_rollback ── */

/** 快照句柄只接受 .trae/snapshots 下的文件，且目标文件名必须在白名单内 */
const ROLLBACK_TARGETS = new Set(['board.json', 'canvas.json']);

export const projectRollbackTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'project_rollback',
      description: [
        '用 board_patch / canvas_patch 返回的 handle 把文件回滚到那次修改之前的状态。',
        '回滚本身也会先给「当前版本」再拍一张快照，所以回滚也能再回滚，不会丢东西。',
        '什么时候该用：用户说「刚才那步改错了，退回去」。handle 形如 .trae/snapshots/1700000000000-board.json。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string', description: 'board_patch / canvas_patch 返回的快照句柄' },
        },
        required: ['handle'],
      },
    },
  },
  risk: (args) => `Agent 要用快照回滚画布/分镜表：${String(args.handle || '?')}`,
  async run(args, ctx) {
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能回滚文件。';
    const raw = String(args.handle ?? '').trim();
    if (!raw) return '缺少 handle（快照句柄）';
    const normalized = raw.replace(/\\/g, '/');
    if (!/^\.trae\/snapshots\/[\w.-]+\.json$/.test(normalized)) {
      return `handle 不合法：只接受 .trae/snapshots/<时间戳>-board.json 这类句柄（收到 ${raw}）`;
    }
    const snapshotAbs = path.join(ctx.root, ...normalized.split('/'));
    if (!fs.existsSync(snapshotAbs)) return `快照不存在：${normalized}`;
    const fileName = normalized.split('/').pop()!.replace(/^\d+?-/, '');
    if (!ROLLBACK_TARGETS.has(fileName)) return `该快照的目标文件不在可回滚范围内：${fileName}`;

    const snapshotRead = readText(snapshotAbs);
    if (snapshotRead.error) return `读取快照失败：${snapshotRead.error}`;
    const targetAbs = path.join(ctx.root, fileName);
    const currentRead = readText(targetAbs);

    // 回滚前先把「现在这一版」拍下来：回滚本身也要可撤销
    const backup = currentRead.text !== undefined ? takeSnapshot(ctx.root, fileName, currentRead.text) : null;
    atomicWrite(targetAbs, snapshotRead.text!);

    const restored = parseJson(snapshotRead.text!, fileName);
    return ok('project_rollback', {
      handle: normalized,
      file: fileName,
      backup: backup?.handle ?? null,
      snapshotBytes: snapshotRead.text!.length,
      validJson: !restored.error,
      ...(fileName === 'board.json' && Array.isArray(restored.value)
        ? { shots: (restored.value as unknown[]).length }
        : {}),
      ...(fileName === 'canvas.json' && Array.isArray(asObject(restored.value)?.nodes)
        ? { nodes: (asObject(restored.value)!.nodes as unknown[]).length }
        : {}),
    }, ctx.maxOutput);
  },
};

export const PROJECT_PATCH_TOOLS: AgentTool[] = [boardPatchTool, canvasPatchTool, projectRollbackTool];
