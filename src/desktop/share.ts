/**
 * 会话 / 画布分享包（D4）
 *
 * 目标：把"这块画布 + 它引用到的素材"打成一个能发给别人的包，对方解压后能看懂也能量缺什么。
 *
 * 三条约束：
 * - **素材清单不许静默丢**：引用了但找不到的文件要写进 `missing` 并回给用户，
 *   不能打出一个"看起来完整、实际缺素材"的包；
 * - **只收项目目录内的文件**：`file://` 与绝对路径先解析再校验是否在项目目录内，
 *   否则一个画布就能把整台机器的任意文件塞进分享包；
 * - **纯逻辑**：读盘/存在性判断由调用方注入，门禁可以直接跑。
 */
import path from 'node:path';

export const SHARE_SCHEMA = 'qframe-share';
export const SHARE_VERSION = 1;

/** 画布节点里可能指向素材的字段 */
const REF_FIELDS = ['src', 'poster', 'firstFrameSrc', 'audio', 'audioSrc', 'cover', 'refImage', 'thumbnail'];
const REF_LIST_FIELDS = ['frames', 'refs', 'layers', 'images'];

export type ShareRefSource = 'field' | 'list';

export interface ShareRef {
  /** 所属节点 id（拿不到时为空串） */
  nodeId: string;
  /** 字段名，如 src / poster */
  field: string;
  source: ShareRefSource;
  /** 原始引用值 */
  value: string;
}

export interface ShareFileEntry {
  /** zip 内路径，统一用 assets/ 前缀，避免和 canvas.json 撞名 */
  name: string;
  /** 磁盘绝对路径（已确认在项目目录内且存在） */
  file: string;
}

export interface ShareMissing {
  value: string;
  nodeId: string;
  field: string;
  reason: string;
}

export interface ShareManifest {
  schema: string;
  version: number;
  exportedAt: string;
  project: { id: string; name: string };
  files: Array<{ name: string; bytes: number }>;
  missing: ShareMissing[];
  counts: { nodes: number; edges: number; groups: number };
}

/** 只认这几种扩展名，避免把日志/缓存也塞进分享包 */
const REF_EXT = /\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|mp3|wav|m4a|aac|flac|ogg|json)$/i;

function looksLikeRef(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (text.startsWith('data:')) return false;
  if (/^(https?:)?\/\//i.test(text)) return false;
  return REF_EXT.test(text) || /^(file:|[a-zA-Z]:[\\/]|\/)/.test(text);
}

/** 遍历画布里的所有素材引用；`apply` 用于就地改写（collect 时是空操作） */
type RefVisitor = (
  nodeId: string,
  field: string,
  source: ShareRefSource,
  value: string,
  apply: (next: string) => void,
) => void;

function walkBoardRefs(board: unknown, visit: RefVisitor): void {
  const nodes = board && typeof board === 'object' && Array.isArray((board as { nodes?: unknown[] }).nodes)
    ? (board as { nodes: unknown[] }).nodes
    : [];
  const walk = (node: Record<string, unknown>, nodeId: string) => {
    REF_FIELDS.forEach((field) => {
      const value = node[field];
      if (typeof value === 'string' && looksLikeRef(value)) {
        visit(nodeId, field, 'field', value, (next) => { node[field] = next; });
      }
    });
    REF_LIST_FIELDS.forEach((field) => {
      const list = node[field];
      if (!Array.isArray(list)) return;
      list.forEach((item, index) => {
        const value = typeof item === 'string' ? item : item && typeof (item as { src?: unknown }).src === 'string' ? String((item as { src: string }).src) : '';
        if (!looksLikeRef(value)) return;
        const apply = (next: string) => {
          if (typeof item === 'string') list[index] = next;
          else (item as { src: string }).src = next;
        };
        visit(nodeId, field, 'list', value, apply);
      });
    });
  };
  nodes.forEach((raw) => {
    if (!raw || typeof raw !== 'object') return;
    const node = raw as Record<string, unknown>;
    walk(node, String(node.id || ''));
  });
}

/** 从画布数据里抽出所有素材引用（递归遍历节点，去重） */
export function collectShareRefs(board: unknown): ShareRef[] {
  const out: ShareRef[] = [];
  const seen = new Set<string>();
  walkBoardRefs(board, (nodeId, field, source, value) => {
    // 按"文件"去重：同一个文件被 src 与 poster 同时引用只记一条
    if (seen.has(value)) return;
    seen.add(value);
    out.push({ nodeId, field, source, value });
  });
  return out;
}

/** 引用值归一成正斜杠路径（file:// 先解码成磁盘路径） */
function normalizeRefPath(value: string): string {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('file://')) {
    const resolved = resolveShareRef(text);
    return resolved.path ? resolved.path.replace(/\\/g, '/') : '';
  }
  return text.replace(/\\/g, '/');
}

/**
 * 导入时改写画布引用（D4）
 *
 * 分享包里的 canvas.json 保留的是导出方机器上的绝对路径，直接落库就是一堆破图；
 * 这里按「zip 内 `assets/<相对项目目录>` 剥离前缀后做最长后缀匹配」改回相对路径。
 * 匹配不上的引用**保留原值**并计入 unresolved，不猜路径、不删节点。
 */
export function remapShareBoard(
  board: unknown,
  files: Array<{ name: string }>,
): { board: unknown; rewritten: number; unresolved: string[] } {
  const copy = JSON.parse(JSON.stringify(board ?? null)) as unknown;
  const rels = files
    .map((item) => String(item && item.name ? item.name : '').replace(/\\/g, '/'))
    .filter((name) => name.startsWith('assets/'))
    .map((name) => name.slice('assets/'.length))
    .filter(Boolean);
  // 最长优先：避免短路径抢先命中同后缀的长路径
  const sorted = [...rels].sort((a, b) => b.length - a.length);
  const unresolved: string[] = [];
  let rewritten = 0;
  walkBoardRefs(copy, (_nodeId, _field, _source, value, apply) => {
    const normalized = normalizeRefPath(value);
    if (!normalized) {
      unresolved.push(value);
      return;
    }
    // 已经是相对路径（旧包或本地新建的引用）就直接保留
    if (rels.includes(normalized)) return;
    const hit = sorted.find((rel) => normalized === rel || normalized.endsWith(`/${rel}`));
    if (!hit) {
      unresolved.push(value);
      return;
    }
    apply(hit);
    rewritten += 1;
  });
  return { board: copy, rewritten, unresolved };
}


/** 引用值 → 磁盘路径；返回原因说明为什么不收，便于如实回报 */
export function resolveShareRef(value: string): { path: string; reason?: string } {
  const text = value.trim();
  if (text.startsWith('file://')) {
    let decoded = text.slice('file://'.length);
    if (/^[a-zA-Z]:/.test(decoded) === false && decoded.startsWith('/')) decoded = decoded.slice(1);
    try {
      return { path: decodeURIComponent(decoded).replace(/\//g, '\\') };
    } catch {
      return { path: '', reason: 'file:// 地址无法解码' };
    }
  }
  if (/^[a-zA-Z]:[\\/]/.test(text)) return { path: text };
  if (text.startsWith('/') || text.startsWith('\\')) return { path: text };
  return { path: text, reason: 'rel' };
}

function insideDir(file: string, dir: string): boolean {
  const norm = (input: string) => path.posix.normalize(input.replace(/\\/g, '/')).replace(/\/+$/, '');
  const target = norm(file);
  const root = norm(dir);
  if (target === root) return false;
  return target.startsWith(`${root}/`);
}

/** 相对路径打平到项目目录；绝对路径必须落在项目目录内 */
export function planShareFiles(
  refs: ShareRef[],
  options: { projectDir: string; exists: (file: string) => boolean; sizeOf?: (file: string) => number },
): { files: ShareFileEntry[]; missing: ShareMissing[] } {
  const files: ShareFileEntry[] = [];
  const missing: ShareMissing[] = [];
  const taken = new Set<string>();
  refs.forEach((ref) => {
    const resolved = resolveShareRef(ref.value);
    if (!resolved.path) {
      missing.push({ value: ref.value, nodeId: ref.nodeId, field: ref.field, reason: resolved.reason || '无法解析' });
      return;
    }
    const abs = resolved.path.includes(':') || resolved.path.startsWith('\\')
      ? resolved.path
      : `${options.projectDir.replace(/[\\/]+$/, '')}/${resolved.path.replace(/^[\\/]+/, '')}`;
    if (!insideDir(abs, options.projectDir)) {
      missing.push({ value: ref.value, nodeId: ref.nodeId, field: ref.field, reason: '不在项目目录内，未打包' });
      return;
    }
    if (!options.exists(abs)) {
      missing.push({ value: ref.value, nodeId: ref.nodeId, field: ref.field, reason: '文件不存在' });
      return;
    }
    const rel = abs.slice(abs.indexOf(options.projectDir.replace(/[\\/]+$/, '')) + options.projectDir.replace(/[\\/]+$/, '').length + 1);
    const name = `assets/${rel.replace(/\\/g, '/')}`;
    if (taken.has(name)) return;
    taken.add(name);
    files.push({ name, file: abs });
  });
  return { files, missing };
}

/** zip 内文件名净化：去掉 Windows 非法字符与控制符 */
export function sanitizeShareName(name: string): string {
  const cleaned = String(name || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .slice(0, 60);
  return cleaned || 'quanframe-share';
}

export function buildShareManifest(input: {
  projectId: string;
  projectName: string;
  exportedAt: string;
  files: ShareFileEntry[];
  missing: ShareMissing[];
  bytesOf?: (file: string) => number;
  counts: { nodes: number; edges: number; groups: number };
}): ShareManifest {
  return {
    schema: SHARE_SCHEMA,
    version: SHARE_VERSION,
    exportedAt: input.exportedAt,
    project: { id: input.projectId, name: input.projectName },
    files: input.files.map((item) => ({ name: item.name, bytes: input.bytesOf ? input.bytesOf(item.file) : 0 })),
    missing: input.missing,
    counts: { ...input.counts },
  };
}

/** 导入前校验：别人给的包先看形式上对不对，再谈解压 */
export function validateShareManifest(raw: unknown): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  if (!input) return { ok: false, issues: ['manifest 不是对象'] };
  if (String(input.schema || '') !== SHARE_SCHEMA) issues.push(`schema 应为 ${SHARE_SCHEMA}`);
  if (Number(input.version) !== SHARE_VERSION) issues.push(`版本不兼容：需要 ${SHARE_VERSION}`);
  const project = input.project as { id?: unknown; name?: unknown } | undefined;
  if (!project || typeof project.id !== 'string' || !project.id) issues.push('缺少 project.id');
  if (!Array.isArray(input.files)) issues.push('files 不是数组');
  if (!Array.isArray(input.missing)) issues.push('missing 不是数组');
  return { ok: issues.length === 0, issues };
}

