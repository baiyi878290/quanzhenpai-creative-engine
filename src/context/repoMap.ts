import fs from 'node:fs';
import path from 'node:path';

const IGNORE = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
]);

/** 生成轻量仓库地图：只给目录结构，让模型知道去哪找文件，而不是把仓库塞进上下文 */
/** 缓存：同一工作区 20 秒内复用，避免每个回合都重走一遍目录树（内容等价，省的是构建开销） */
const CACHE_TTL_MS = 20_000;
const cache = new Map<string, { at: number; limit: number; text: string }>();

export function buildRepoMap(root: string, limit = 200): string {
  const hit = cache.get(root);
  if (hit && hit.limit === limit && Date.now() - hit.at < CACHE_TTL_MS) return hit.text;
  const text = buildRepoMapUncached(root, limit);
  cache.set(root, { at: Date.now(), limit, text });
  return text;
}

/** 仓库地图指纹：用来判断「这轮的结构和上轮是不是同一份」 */
export function repoMapFingerprint(text: string): string {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 结构未变化时的替代注入：只给顶层条目 + 指纹。
 * 同一会话里第二次及以后不再重发整张地图（真实仓库约 2000 tokens），
 * 需要具体路径时模型用 list_dir / search 现场取，避免每轮重复付这份固定开销。
 */
export function repoMapDigest(text: string, limit = 24): string {
  const lines = text.split('\n').filter((line) => line && !line.startsWith('...('));
  if (lines.length === 0) return '(空仓库)';
  const tops = lines.filter((line) => line.replace(/\/$/, '').split('/').length === 1);
  const shown = (tops.length > 0 ? tops : lines).slice(0, limit);
  const more = tops.length > shown.length ? `\n…另有 ${tops.length - shown.length} 个顶层条目` : '';
  return [
    `仓库结构未变化（指纹 ${repoMapFingerprint(text)}，共 ${lines.length} 项，这里只列顶层 ${shown.length} 项）：`,
    shown.join('\n'),
    more,
    '需要具体文件时用 list_dir / search 现场查看，不要臆测路径。',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

function buildRepoMapUncached(root: string, limit: number): string {
  const out: string[] = [];

  const walk = (dir: string, prefix: string): void => {
    if (out.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort(
      (a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (IGNORE.has(entry.name)) continue;
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(`${rel}/`);
        walk(path.join(dir, entry.name), rel);
      } else {
        out.push(rel);
      }
    }
  };

  walk(root, '');
  const truncated = out.length >= limit;
  return out.join('\n') + (truncated ? `\n...(已截断，仅显示前 ${limit} 项)` : '');
}
