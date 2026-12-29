/**
 * 数据根目录解析与迁移
 *
 * 目录优先级：MCODEX_DATA_DIR 环境变量 > 用户选择的指针文件 > 默认（文档/mCodex Studio）。
 * 指针文件放在 userData 下，便于测试用 --user-data-dir 隔离，也避免把“指向哪里”写进被迁移的目录里。
 *
 * 迁移策略：只复制、不删除；复制后改写 JSON 中指向旧根目录的绝对路径，避免画布素材断链。
 */
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

/** 根目录下的固定名称，默认目录与“按盘符推荐”的目录都叫这个 */
export const ROOT_NAME = 'mCodex Studio';

export interface DataRootInfo {
  root: string;
  defaultRoot: string;
  source: 'env' | 'pointer' | 'default';
}

export interface DriveInfo {
  root: string;
  freeBytes: number;
  totalBytes: number;
}

export interface CopyProgress {
  copiedBytes: number;
  totalBytes: number;
  files: number;
  current: string;
}

export function defaultDataRoot(): string {
  return path.join(app.getPath('documents'), ROOT_NAME);
}

export function pointerFile(): string {
  return path.join(app.getPath('userData'), 'data-dir.json');
}

/** 规范化用户输入：去引号、要求绝对路径、解析为无尾斜杠的绝对路径 */
export function normalizeDir(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim().replace(/^"(.*)"$/, '$1');
  if (!raw || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

export function readPointer(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pointerFile(), 'utf8')) as { dir?: unknown };
    return normalizeDir(parsed.dir);
  } catch {
    // 文件不存在或损坏都视为未设置
    return null;
  }
}

/** 原子写入指针；dir 为 null 表示恢复默认（删除指针文件） */
export function writePointer(dir: string | null): void {
  const file = pointerFile();
  if (!dir) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* 删除失败不阻塞切换流程 */
    }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ dir: path.resolve(dir), updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function resolveDataRoot(): DataRootInfo {
  const fallback = defaultDataRoot();
  const envDir = normalizeDir(process.env.MCODEX_DATA_DIR);
  if (envDir) return { root: envDir, defaultRoot: fallback, source: 'env' };
  const pointer = readPointer();
  if (pointer) return { root: pointer, defaultRoot: fallback, source: 'pointer' };
  return { root: fallback, defaultRoot: fallback, source: 'default' };
}

/** 目标路径所在卷的可用/总容量；目标不存在时向上找到已存在的祖先 */
export function volumeSpace(target: string): { freeBytes: number; totalBytes: number } {
  let probe = path.resolve(target);
  for (let i = 0; i < 12; i += 1) {
    try {
      const stats = fs.statfsSync(probe);
      const blockSize = Number(stats.bsize);
      return { freeBytes: Number(stats.bavail) * blockSize, totalBytes: Number(stats.blocks) * blockSize };
    } catch {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return { freeBytes: 0, totalBytes: 0 };
}

/** 枚举本机盘符（Windows）或根分区（其他平台），按可用空间降序 */
export function listDrives(): DriveInfo[] {
  const roots: string[] = [];
  if (process.platform === 'win32') {
    for (let code = 65; code <= 90; code += 1) {
      const root = `${String.fromCharCode(code)}:\\`;
      try {
        if (fs.existsSync(root)) roots.push(root);
      } catch {
        /* 无权限的盘符直接跳过 */
      }
    }
  } else {
    roots.push('/');
  }
  return roots
    .map((root) => ({ root, ...volumeSpace(root) }))
    .filter((item) => item.totalBytes > 0)
    .sort((a, b) => b.freeBytes - a.freeBytes);
}

/** 推荐目录：可用空间最大的盘符下的 <盘符>:\mCodex Studio */
export function recommendedTarget(): { dir: string; root: string; freeBytes: number; totalBytes: number } | null {
  const best = listDrives()[0];
  if (!best) return null;
  return { dir: path.join(best.root, ROOT_NAME), root: best.root, freeBytes: best.freeBytes, totalBytes: best.totalBytes };
}

/** 统计目录体积与文件数；不可读项直接跳过 */
export function scanTree(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (target: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          bytes += fs.statSync(full).size;
          files += 1;
        } catch {
          /* 单个文件读不到不影响整体迁移 */
        }
      }
    }
  };
  walk(dir);
  return { bytes, files };
}

/**
 * 递归复制目录；onProgress 按时间节流回调，最后一次一定回调。
 * 返回复制的文件数。已存在的同名文件会被覆盖（目标目录在迁移前已校验为空）。
 */
export function copyTree(from: string, to: string, onProgress?: (progress: CopyProgress) => void): number {
  const total = scanTree(from);
  let copiedBytes = 0;
  let files = 0;
  let lastAt = 0;
  const emit = (current: string, force = false) => {
    const now = Date.now();
    if (!onProgress) return;
    if (!force && now - lastAt < 150) return;
    lastAt = now;
    onProgress({ copiedBytes, totalBytes: total.bytes, files, current });
  };
  const walk = (source: string, target: string) => {
    fs.mkdirSync(target, { recursive: true });
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(source, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const src = path.join(source, entry.name);
      const dst = path.join(target, entry.name);
      if (entry.isDirectory()) {
        walk(src, dst);
      } else if (entry.isFile()) {
        try {
          fs.copyFileSync(src, dst);
          copiedBytes += fs.statSync(dst).size;
          files += 1;
          emit(dst);
        } catch {
          /* 单个文件复制失败继续，最终由文件数对比发现 */
        }
      }
    }
  };
  walk(from, to);
  emit(to, true);
  return files;
}

/**
 * 把目录下所有 JSON 中指向旧根的绝对路径改写为新根。
 * 覆盖三种写法：JSON 转义的双反斜杠、正斜杠、原生单反斜杠。返回被改写的文件数。
 */
export function rewriteRootPaths(dir: string, oldRoot: string, newRoot: string): number {
  const oldNative = path.resolve(oldRoot);
  const nextNative = path.resolve(newRoot);
  if (oldNative.toLowerCase() === nextNative.toLowerCase()) return 0;
  const pairs: Array<[string, string]> = [
    [oldNative.replace(/\\/g, '\\\\'), nextNative.replace(/\\/g, '\\\\')],
    [oldNative.replace(/\\/g, '/'), nextNative.replace(/\\/g, '/')],
    [oldNative, nextNative],
  ];
  let changed = 0;
  const walk = (target: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile() || !/\.json$/i.test(entry.name)) continue;
      try {
        const raw = fs.readFileSync(full, 'utf8');
        let next = raw;
        for (const [from, to] of pairs) {
          if (next.includes(from)) next = next.split(from).join(to);
        }
        if (next !== raw) {
          fs.writeFileSync(full, next, 'utf8');
          changed += 1;
        }
      } catch {
        /* 单个 JSON 改写失败跳过，复制出来的原文件仍然可用 */
      }
    }
  };
  walk(dir);
  return changed;
}

/**
 * 校验目标目录，返回 null 表示可用，否则返回面向用户的错误文案。
 * 校验通过时会创建目录并做一次写探针，因此调用后目录已就绪。
 */
export function validateTarget(input: string, currentRoot: string): string | null {
  const target = normalizeDir(input);
  if (!target) return '请选择绝对路径目录';
  if (/^[a-zA-Z]:\\?$/.test(target)) return '不能直接使用盘符根目录，请指定子目录（例如 H:\\mCodex Studio）';
  const current = path.resolve(currentRoot).toLowerCase();
  const next = target.toLowerCase();
  if (next === current) return '目标目录与当前数据目录相同';
  const withSep = (value: string) => (value.endsWith(path.sep) ? value : value + path.sep);
  if (next.startsWith(withSep(current)) || current.startsWith(withSep(next))) {
    return '目标目录不能与当前数据目录互相包含';
  }
  if (fs.existsSync(target)) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(target);
    } catch {
      return '目标目录不可读';
    }
    if (entries.length > 0) return '目标目录不是空目录，请选择空目录或新目录';
  } else {
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (error) {
      return `无法创建目标目录：${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const probe = path.join(target, '.mcodex-write-test');
  try {
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.rmSync(probe, { force: true });
  } catch {
    return '目标目录不可写';
  }
  return null;
}
