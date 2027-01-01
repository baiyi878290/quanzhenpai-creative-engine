/**
 * apply_patch 协议（Codex 兼容子集）
 *
 * 一段补丁里可以同时出现多个文件的增 / 改 / 删，格式：
 *
 *   *** Begin Patch
 *   *** Add File: src/a.ts
 *   +第一行
 *   +第二行
 *   *** Update File: src/b.ts
 *   @@ 可选的定位说明，会被忽略
 *    保留的上下文行
 *   -被删掉的行
 *   +新增的行
 *   *** Delete File: src/c.ts
 *   *** End Patch
 *
 * 三条硬约定，写在这里避免各处各理解：
 * 1. 路径一律相对工作区根目录，出现绝对路径或 .. 段直接判错，不交给调用方兜底；
 * 2. 每个 update 段必须能整段精确匹配上，匹配不上就报错并指出第几段，不做模糊猜测；
 * 3. 解析与执行分离：parsePatch 只认语法，applyPatchOps 只认 IO，便于在不同后端上复用
 *    （真实磁盘 / 待审补丁队列）。
 */

export interface PatchHunk {
  /** ' 与 -' 行按顺序组成的待匹配块 */
  oldBlock: string[];
  /** ' 与 +' 行按顺序组成的替换块 */
  newBlock: string[];
  /** '-' 行数，给 UI 的 +/- 统计用 */
  removed: number;
  /** '+' 行数 */
  added: number;
}

export type PatchOp =
  | { kind: 'add'; path: string; lines: string[] }
  | { kind: 'update'; path: string; hunks: PatchHunk[] }
  | { kind: 'delete'; path: string };

export type ParsePatchResult = { ok: true; ops: PatchOp[] } | { ok: false; error: string };

export interface PatchVfs {
  /** 不存在返回 null（不抛错），补丁本身要能区分「空文件」与「没有这个文件」 */
  read(abs: string): string | null;
  write(abs: string, content: string): void;
  remove(abs: string): void;
}

export interface PatchFileResult {
  path: string;
  kind: 'add' | 'update' | 'delete';
  added: number;
  removed: number;
}

export type ApplyPatchResult =
  | { ok: true; results: PatchFileResult[] }
  | { ok: false; error: string; results: PatchFileResult[] };

const BEGIN = '*** Begin Patch';
const END_PREFIX = '*** End Patch';
const HEADER = /^\*\*\* (Add|Update|Delete) File: (.+)$/;

function isAbsolutePath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\');
}

/** 补丁里的路径必须是自己写的相对路径，不允许绝对路径与 .. 段 */
function checkPath(raw: string): string | null {
  const value = raw.trim().replace(/^\.\//, '');
  if (!value) return null;
  if (isAbsolutePath(value)) return null;
  const parts = value.split(/[\\/]+/);
  if (parts.some((part) => part === '' || part === '..')) return null;
  return value;
}

function splitLines(text: string): { lines: string[]; trailingNewline: boolean } {
  const normalized = text.replace(/\r\n/g, '\n');
  const trailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

function emptyHunk(): PatchHunk {
  return { oldBlock: [], newBlock: [], removed: 0, added: 0 };
}

/** 只解析语法，不碰文件系统 */
export function parsePatch(text: string): ParsePatchResult {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return { ok: false, error: '补丁内容为空。' };
  const lines = raw.split('\n');
  const ops: PatchOp[] = [];

  let current: PatchOp | null = null;
  let hunk: PatchHunk | null = null;

  /** 把当前累积的一段修改收尾；返回错误文案或 null */
  const flushHunk = (): string | null => {
    if (!hunk) return null;
    const done = hunk;
    hunk = null;
    if (!done.oldBlock.length && !done.newBlock.length) return null;
    if (!done.oldBlock.length) return '有一段修改只有新增行、没有上下文，无法定位；请至少带一行未改动的上下文行。';
    if (current && current.kind === 'update') current.hunks.push(done);
    return null;
  };

  for (const line of lines) {
    if (line === BEGIN) {
      const err = flushHunk();
      if (err) return { ok: false, error: err };
      continue;
    }
    if (line.startsWith(END_PREFIX)) {
      const err = flushHunk();
      if (err) return { ok: false, error: err };
      current = null;
      continue;
    }

    const header = HEADER.exec(line);
    if (header) {
      const err = flushHunk();
      if (err) return { ok: false, error: err };
      const filePath = checkPath(header[2]);
      if (!filePath) return { ok: false, error: `路径非法：${header[2].trim()}（必须是工作区内的相对路径）` };
      if (header[1] === 'Add') current = { kind: 'add', path: filePath, lines: [] };
      else if (header[1] === 'Update') current = { kind: 'update', path: filePath, hunks: [] };
      else current = { kind: 'delete', path: filePath };
      ops.push(current);
      continue;
    }

    // 头部之外的说明文字直接忽略，避免模型顺手写一句解释就整体失败
    if (!current) continue;

    if (current.kind === 'add') {
      if (line === '') {
        current.lines.push('');
        continue;
      }
      if (!line.startsWith('+')) {
        return { ok: false, error: `新增文件 ${current.path} 的每一行都必须以 + 开头，实际收到：${line.slice(0, 40)}` };
      }
      current.lines.push(line.slice(1));
      continue;
    }

    if (current.kind === 'delete') continue;
    // update 段里的纯空行当噪声跳过：它既不是上下文也不是修改，放过比判错更有用
    if (line === '') continue;

    if (line.startsWith('@@')) {
      const err = flushHunk();
      if (err) return { ok: false, error: err };
      hunk = emptyHunk();
      continue;
    }
    if (line.startsWith('+')) {
      hunk = hunk ?? emptyHunk();
      hunk.newBlock.push(line.slice(1));
      hunk.added++;
      continue;
    }
    if (line.startsWith('-')) {
      hunk = hunk ?? emptyHunk();
      hunk.oldBlock.push(line.slice(1));
      hunk.removed++;
      continue;
    }
    if (line.startsWith(' ')) {
      hunk = hunk ?? emptyHunk();
      hunk.oldBlock.push(line.slice(1));
      hunk.newBlock.push(line.slice(1));
      continue;
    }
    return { ok: false, error: `无法识别的补丁行：${line.slice(0, 60)}` };
  }

  const tailErr = flushHunk();
  if (tailErr) return { ok: false, error: tailErr };
  if (!ops.length) return { ok: false, error: '补丁里没有任何 *** Add/Update/Delete File: 段。' };
  return { ok: true, ops };
}

function findBlock(haystack: string[], needle: string[], from: number): number {
  if (!needle.length) return -1;
  const last = haystack.length - needle.length;
  for (let i = Math.max(0, from); i <= last; i++) {
    let hit = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        hit = false;
        break;
      }
    }
    if (hit) return i;
  }
  return -1;
}

/**
 * 执行解析结果。resolve 负责把补丁里的相对路径换成后端认识的绝对路径
 * （同时承担越界校验）；任何一个文件失败都会返回 ok:false，
 * 是否回滚由调用方决定——队列后端本身是内存态，天然原子；磁盘后端请用 createJournal。
 */
export function applyPatchOps(ops: PatchOp[], vfs: PatchVfs, resolve: (rel: string) => string): ApplyPatchResult {
  const results: PatchFileResult[] = [];

  for (const op of ops) {
    let abs: string;
    try {
      abs = resolve(op.path);
    } catch (err) {
      return { ok: false, error: (err as Error).message, results };
    }

    if (op.kind === 'add') {
      if (vfs.read(abs) !== null) {
        return { ok: false, error: `文件已存在，不能用 Add File 覆盖：${op.path}`, results };
      }
      const content = op.lines.length ? `${op.lines.join('\n')}\n` : '';
      vfs.write(abs, content);
      results.push({ path: op.path, kind: 'add', added: op.lines.length, removed: 0 });
      continue;
    }

    const before = vfs.read(abs);
    if (before === null) {
      return { ok: false, error: `文件不存在：${op.path}`, results };
    }

    if (op.kind === 'delete') {
      const removed = splitLines(before).lines.length;
      vfs.remove(abs);
      results.push({ path: op.path, kind: 'delete', added: 0, removed });
      continue;
    }

    const { lines, trailingNewline } = splitLines(before);
    let cursor = 0;
    let added = 0;
    let removed = 0;

    if (!op.hunks.length) {
      return { ok: false, error: `${op.path} 的 Update 段里没有任何修改行。`, results };
    }

    for (let i = 0; i < op.hunks.length; i++) {
      const hunk = op.hunks[i];
      const at = findBlock(lines, hunk.oldBlock, cursor);
      if (at < 0) {
        return {
          ok: false,
          error: `第 ${i + 1} 段没有在 ${op.path} 里精确匹配到，请先用 read_file 确认原文（含缩进）。`,
          results,
        };
      }
      lines.splice(at, hunk.oldBlock.length, ...hunk.newBlock);
      cursor = at + hunk.newBlock.length;
      added += hunk.added;
      removed += hunk.removed;
    }

    vfs.write(abs, `${lines.join('\n')}${trailingNewline ? '\n' : ''}`);
    results.push({ path: op.path, kind: 'update', added, removed });
  }

  return { ok: true, results };
}

/** 解析 + 执行一步到位 */
export function applyPatch(text: string, vfs: PatchVfs, resolve: (rel: string) => string): ApplyPatchResult {
  const parsed = parsePatch(text);
  if (!parsed.ok) return { ok: false, error: parsed.error, results: [] };
  return applyPatchOps(parsed.ops, vfs, resolve);
}

export interface Journal {
  vfs: PatchVfs;
  /** 逆序恢复所有被改过的文件；原本不存在的文件会被删掉 */
  rollback(): string[];
  /** 确认提交，清空备份 */
  commit(): void;
  touched(): string[];
}

/** 给磁盘后端加一层「改过什么」记账，失败时可整段回滚 */
export function createJournal(inner: PatchVfs): Journal {
  const backups = new Map<string, string | null>();
  const order: string[] = [];

  const remember = (abs: string): void => {
    if (backups.has(abs)) return;
    backups.set(abs, inner.read(abs));
    order.push(abs);
  };

  const vfs: PatchVfs = {
    read: (abs) => inner.read(abs),
    write: (abs, content) => {
      remember(abs);
      inner.write(abs, content);
    },
    remove: (abs) => {
      remember(abs);
      inner.remove(abs);
    },
  };

  return {
    vfs,
    touched: () => [...order],
    commit: () => {
      backups.clear();
      order.length = 0;
    },
    rollback: () => {
      for (let i = order.length - 1; i >= 0; i--) {
        const abs = order[i];
        const before = backups.get(abs) ?? null;
        if (before === null) inner.remove(abs);
        else inner.write(abs, before);
      }
      const restored = [...order];
      backups.clear();
      order.length = 0;
      return restored;
    },
  };
}

/** 给模型看的执行回执：一行一个文件，避免它以为整段补丁只改了一个文件 */
export function patchReceipt(results: PatchFileResult[]): string {
  const label = { add: '新增', update: '修改', delete: '删除' } as const;
  return results.map((item) => `${label[item.kind]} ${item.path}（+${item.added} -${item.removed}）`).join('\n');
}
