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
export function buildRepoMap(root: string, limit = 200): string {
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
