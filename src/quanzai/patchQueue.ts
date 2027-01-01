import fs from 'node:fs';
import path from 'node:path';

export interface PatchEntry {
  id: string;
  absPath: string;
  relPath: string;
  kind: 'create' | 'update';
  before: string | null;
  after: string;
  diff: string;
}

export interface PatchIO {
  exists(abs: string): boolean;
  read(abs: string): string;
  write(abs: string, content: string): void;
}

const nodeIo: PatchIO = {
  exists: (abs) => fs.existsSync(abs),
  read: (abs) => fs.readFileSync(abs, 'utf8'),
  write: (abs, content) => {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  },
};

type Op = { type: ' ' | '-' | '+'; line: string };

/** 行级 LCS；超大文件退化为整体替换，避免 O(n*m) 把主进程卡住 */
function diffOps(a: string[], b: string[]): Op[] {
  if (a.length * b.length > 4_000_000) {
    return [...a.map((line) => ({ type: '-' as const, line })), ...b.map((line) => ({ type: '+' as const, line }))];
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: ' ', line: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: '-', line: a[i] });
      i++;
    } else {
      ops.push({ type: '+', line: b[j] });
      j++;
    }
  }
  while (i < n) ops.push({ type: '-', line: a[i++] });
  while (j < m) ops.push({ type: '+', line: b[j++] });
  return ops;
}

/** 生成 unified diff（3 行上下文），给 UI 直接着色用 */
export function unifiedDiff(relPath: string, before: string | null, after: string): string {
  const oldLines = before === null ? [] : before.split('\n');
  const newLines = after.split('\n');
  const ops = diffOps(oldLines, newLines);

  let oldNo = before === null ? 0 : 1;
  let newNo = 1;
  const numbered = ops.map((op) => {
    const rec = { ...op, oldNo, newNo };
    if (op.type !== '+') oldNo++;
    if (op.type !== '-') newNo++;
    return rec;
  });

  const changed = numbered.map((rec, idx) => (rec.type === ' ' ? -1 : idx)).filter((idx) => idx >= 0);
  if (!changed.length) return '';

  const context = 3;
  const groups: Array<[number, number]> = [];
  for (const idx of changed) {
    const start = Math.max(0, idx - context);
    const end = Math.min(numbered.length - 1, idx + context);
    const last = groups[groups.length - 1];
    if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
    else groups.push([start, end]);
  }

  const out: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const [start, end] of groups) {
    const body = numbered.slice(start, end + 1);
    const oldStart = body.find((rec) => rec.type !== '+')?.oldNo ?? 0;
    const newStart = body.find((rec) => rec.type !== '-')?.newNo ?? 0;
    const oldCount = body.filter((rec) => rec.type !== '+').length;
    const newCount = body.filter((rec) => rec.type !== '-').length;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const rec of body) out.push(`${rec.type}${rec.line}`);
  }
  return `${out.join('\n')}\n`;
}

/** diff 里的增删统计，给「已暂存」回执用 */
export function diffStat(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}

/**
 * 待审补丁队列：agent 的所有写入先落在这里，用户点「接受」才真正写盘。
 * 同一个文件多次改写合并成一条，before 始终保留最初的磁盘内容，diff 才有意义。
 */
export class PatchQueue {
  private readonly items = new Map<string, PatchEntry>();
  private seq = 0;

  constructor(private readonly root: string, private readonly io: PatchIO = nodeIo) {}

  get workspaceRoot(): string {
    return this.root;
  }

  private assertInside(abs: string): void {
    const rel = path.relative(this.root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`路径越界：${abs}`);
  }

  private rel(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }

  private findByAbs(abs: string): PatchEntry | undefined {
    for (const entry of this.items.values()) {
      if (entry.absPath === abs) return entry;
    }
    return undefined;
  }

  /** 队列里的最新内容优先；没有则回落到磁盘 */
  contentOf(absPath: string): string | null {
    const abs = path.resolve(absPath);
    const staged = this.findByAbs(abs);
    if (staged) return staged.after;
    if (this.io.exists(abs)) return this.io.read(abs);
    return null;
  }

  stageWrite(absPath: string, content: string): PatchEntry {
    const abs = path.resolve(absPath);
    this.assertInside(abs);
    const existing = this.findByAbs(abs);
    if (existing) {
      existing.after = content;
      existing.diff = unifiedDiff(existing.relPath, existing.before, content);
      return existing;
    }
    const exists = this.io.exists(abs);
    const before = exists ? this.io.read(abs) : null;
    const relPath = this.rel(abs);
    const entry: PatchEntry = {
      id: `p${++this.seq}`,
      absPath: abs,
      relPath,
      kind: exists ? 'update' : 'create',
      before,
      after: content,
      diff: unifiedDiff(relPath, before, content),
    };
    this.items.set(entry.id, entry);
    return entry;
  }

  list(): PatchEntry[] {
    return [...this.items.values()];
  }

  get(id: string): PatchEntry | null {
    return this.items.get(id) ?? null;
  }

  size(): number {
    return this.items.size;
  }

  accept(ids: string[]): { written: string[]; failed: Array<{ path: string; error: string }> } {
    const written: string[] = [];
    const failed: Array<{ path: string; error: string }> = [];
    for (const id of ids) {
      const entry = this.items.get(id);
      if (!entry) {
        failed.push({ path: id, error: '补丁不存在（可能已被接受或拒绝）' });
        continue;
      }
      try {
        this.io.write(entry.absPath, entry.after);
        written.push(entry.relPath);
        this.items.delete(id);
      } catch (err) {
        failed.push({ path: entry.relPath, error: (err as Error).message });
      }
    }
    return { written, failed };
  }

  reject(ids: string[]): number {
    let rejected = 0;
    for (const id of ids) {
      if (this.items.delete(id)) rejected++;
    }
    return rejected;
  }

  clear(): void {
    this.items.clear();
  }
}
