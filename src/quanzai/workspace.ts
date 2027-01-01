import fs from 'node:fs';
import path from 'node:path';
import { detectVerifyCommand } from '../agent/verify.js';

/** 文件树里不展示的目录：既省 IO，也避免 agent 看到自己不该碰的产物 */
export const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-desktop',
  'dist-quanzai',
  'release',
  'release-quanzai',
  '.next',
  '.nuxt',
  '.cache',
  'coverage',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
  'target',
]);

export interface TreeNode {
  name: string;
  rel: string;
  type: 'dir' | 'file';
  size?: number;
}

export interface ProjectKind {
  kinds: string[];
  testCommand: string | null;
}

/** 任何越出工作区根目录的路径都必须在这里被拦住 */
export function resolveIn(root: string, rel: string): string {
  const abs = path.resolve(root, rel || '.');
  const relToRoot = path.relative(root, abs);
  if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
    throw new Error(`路径越界：${rel}`);
  }
  return abs;
}

export function readTree(root: string, rel = '.', depth = 1): TreeNode[] {
  const dir = resolveIn(root, rel);
  const out: TreeNode[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith('.') && entry.name !== '.env.example' && entry.name !== '.gitignore') continue;
    const childAbs = path.join(dir, entry.name);
    const childRel = path.relative(root, childAbs).split(path.sep).join('/');
    if (entry.isDirectory()) {
      out.push({ name: entry.name, rel: childRel, type: 'dir' });
      if (depth > 1) out.push(...readTree(root, childRel, depth - 1));
    } else if (entry.isFile()) {
      let size: number | undefined;
      try {
        size = fs.statSync(childAbs).size;
      } catch {
        size = undefined;
      }
      out.push({ name: entry.name, rel: childRel, type: 'file', size });
    }
  }
  return out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
}

export function readFileSafe(root: string, rel: string, maxBytes = 512 * 1024): { content: string; truncated: boolean } {
  const abs = resolveIn(root, rel);
  const stat = fs.statSync(abs);
  if (!stat.isFile()) throw new Error(`不是文件：${rel}`);
  const handle = fs.openSync(abs, 'r');
  try {
    const size = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(size);
    fs.readSync(handle, buffer, 0, size, 0);
    return { content: buffer.toString('utf8'), truncated: stat.size > maxBytes };
  } finally {
    fs.closeSync(handle);
  }
}

export function writeFileSafe(root: string, rel: string, content: string): void {
  const abs = resolveIn(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

const KIND_FILES: Array<{ file: string; kind: string }> = [
  { file: 'package.json', kind: 'node' },
  { file: 'pyproject.toml', kind: 'python' },
  { file: 'requirements.txt', kind: 'python' },
  { file: 'go.mod', kind: 'go' },
  { file: 'Cargo.toml', kind: 'rust' },
  { file: 'pom.xml', kind: 'java' },
  { file: 'build.gradle', kind: 'java' },
];

export function detectProject(root: string): ProjectKind {
  const kinds: string[] = [];
  for (const item of KIND_FILES) {
    if (fs.existsSync(path.join(root, item.file)) && !kinds.includes(item.kind)) kinds.push(item.kind);
  }
  let testCommand: string | null = null;
  try {
    testCommand = detectVerifyCommand(root);
  } catch {
    testCommand = null;
  }
  return { kinds, testCommand };
}
