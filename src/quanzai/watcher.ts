/**
 * 工作区文件监听
 *
 * 目的只有一个：窗口别停在旧状态——外部改了文件，界面上的树和编辑器要能跟上。
 * Windows 支持 `recursive: true`，一次 watch 就够；macOS/Linux 也支持递归，
 * 真遇到不支持的环境就退化成只看根目录并标记 ready=false，不假装在监听。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface WatcherHandle {
  /** false 表示当前环境不支持递归监听，只能覆盖根目录一级 */
  ready: boolean;
  close(): void;
}

const DEFAULT_IGNORED = ['node_modules', '.git', 'dist', 'dist-desktop', 'dist-quanzai', 'release', 'release-quanzai', 'coverage'];

export interface WatcherOptions {
  debounceMs?: number;
  ignored?: string[];
}

/** 判断一个变更路径是否属于噪声（依赖目录、构建产物、隐藏文件） */
export function isIgnoredPath(rel: string, ignored: string[] = DEFAULT_IGNORED): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return true;
  if (parts.some((part) => part.startsWith('.'))) return true;
  return parts.some((part) => ignored.includes(part));
}

export function createWorkspaceWatcher(
  root: string,
  onChange: (paths: string[]) => void,
  opts: WatcherOptions = {},
): WatcherHandle {
  const debounceMs = opts.debounceMs ?? 400;
  const ignored = opts.ignored ?? DEFAULT_IGNORED;
  const pending = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const flush = (): void => {
    timer = null;
    if (closed || !pending.size) return;
    const paths = [...pending];
    pending.clear();
    onChange(paths);
  };

  const handle = (eventType: string, filename: string | null): void => {
    if (closed) return;
    const rel = filename ? String(filename) : '.';
    if (isIgnoredPath(rel, ignored)) return;
    pending.add(rel);
    if (!timer) timer = setTimeout(flush, debounceMs);
  };

  let watcher: fs.FSWatcher | null = null;
  let ready = true;
  try {
    watcher = fs.watch(root, { recursive: true }, handle);
  } catch {
    // 不支持递归监听时退化：只盯根目录，ready=false 让界面知道粒度更粗
    try {
      watcher = fs.watch(root, handle);
      ready = false;
    } catch {
      watcher = null;
      ready = false;
    }
  }

  return {
    ready,
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
      try {
        watcher?.close();
      } catch {
        // 已经关过了
      }
    },
  };
}

/** 给 UI 的展示用：把绝对路径收敛成工作区相对路径 */
export function toRelative(root: string, changed: string): string {
  const abs = path.resolve(root, changed);
  const rel = path.relative(root, abs);
  return rel.split(path.sep).join('/') || '.';
}
