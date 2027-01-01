/**
 * 轻量符号索引
 *
 * 目标不是做 LSP，而是让助手与界面能回答「这个函数定义在哪个文件第几行」：
 * 逐文件按行跑一组按语言分组的正则，抽定义点，建成一个可搜索的扁平索引。
 *
 * 三条设计取舍：
 * 1. 只有「行首附近」才算定义，避免把调用点当定义（正则全部锚定行首的可选缩进）；
 * 2. 索引带文件指纹缓存，同一工作区重复搜索不重新扫盘；
 * 3. 抽不出来就返回空，不猜——精确度优先于召回率。
 */
import fs from 'node:fs';
import path from 'node:path';

export type SymbolKind = 'function' | 'class' | 'interface' | 'type' | 'const' | 'enum' | 'trait' | 'struct' | 'module';

export interface SymbolEntry {
  name: string;
  kind: SymbolKind;
  relPath: string;
  /** 1 基行号，和 read_file 的显示口径一致 */
  line: number;
}

export interface SymbolIndex {
  entries: SymbolEntry[];
  files: number;
  /** 触到文件数或条目上限时为 true，提醒调用方结果可能不全 */
  truncated: boolean;
  builtAt: number;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-desktop',
  'dist-quanzai',
  'release',
  'release-quanzai',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  '__pycache__',
  'target',
  'build',
  'out',
]);

const CODE_EXT = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java', '.kt', '.kts',
  '.cs', '.php', '.rb', '.swift', '.dart', '.ex', '.exs', '.scala', '.c', '.h', '.cc', '.cpp',
  '.hpp', '.lua', '.sh', '.ps1',
]);

const MAX_FILES = 4000;
const MAX_ENTRIES = 8000;
const MAX_FILE_BYTES = 512 * 1024;

interface Rule {
  re: RegExp;
  kind: SymbolKind;
  /** 取第几个捕获组作为名字 */
  group?: number;
}

const JS_RULES: Rule[] = [
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
  { re: /^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
  { re: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
  { re: /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'type' },
  { re: /^\s*(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
  { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, kind: 'function' },
  { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?function\b/, kind: 'function' },
  { re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/, kind: 'const' },
];

const PY_RULES: Rule[] = [
  { re: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^([A-Z][A-Z0-9_]*)\s*=/, kind: 'const' },
];

const GO_RULES: Rule[] = [
  { re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/, kind: 'function' },
  { re: /^\s*type\s+([A-Za-z_]\w*)\s+struct\b/, kind: 'struct' },
  { re: /^\s*type\s+([A-Za-z_]\w*)\s+interface\b/, kind: 'interface' },
  { re: /^\s*type\s+([A-Za-z_]\w*)\s+/, kind: 'type' },
];

const RS_RULES: Rule[] = [
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'trait' },
  { re: /^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/, kind: 'type' },
];

const JVM_RULES: Rule[] = [
  { re: /^\s*(?:public|private|protected|internal|open|final|abstract|static|\s)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*(?:public|private|protected|internal|static|\s)*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { re: /^\s*(?:public|private|protected|internal|static|\s)*enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { re: /^\s*(?:public|private|protected|internal|override|suspend|inline|open|\s)*fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^\s*(?:public|private|protected|internal|static|final|abstract|synchronized|\s)+[\w<>[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'function' },
];

const CS_RULES: Rule[] = [
  { re: /^\s*(?:public|private|protected|internal|sealed|abstract|static|partial|\s)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*(?:public|private|protected|internal|\s)*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { re: /^\s*(?:public|private|protected|internal|\s)*enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { re: /^\s*(?:public|private|protected|internal|static|virtual|override|async|\s)+[\w<>[\],\s]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*$/, kind: 'function' },
];

const PHP_RULES: Rule[] = [
  { re: /^\s*(?:final\s+|abstract\s+)?class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*interface\s+([A-Za-z_]\w*)/, kind: 'interface' },
  { re: /^\s*trait\s+([A-Za-z_]\w*)/, kind: 'trait' },
  { re: /^\s*(?:public|private|protected|static|\s)*function\s+([A-Za-z_]\w*)/, kind: 'function' },
];

const RB_RULES: Rule[] = [
  { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, kind: 'function' },
  { re: /^\s*class\s+([A-Z]\w*)/, kind: 'class' },
  { re: /^\s*module\s+([A-Z]\w*)/, kind: 'module' },
];

const SWIFT_RULES: Rule[] = [
  { re: /^\s*(?:public\s+|private\s+|internal\s+|open\s+|final\s+)*func\s+([A-Za-z_]\w*)/, kind: 'function' },
  { re: /^\s*(?:public\s+|private\s+|internal\s+|open\s+|final\s+)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*(?:public\s+|private\s+|internal\s+)*struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
  { re: /^\s*(?:public\s+|private\s+|internal\s+)*enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { re: /^\s*(?:public\s+|private\s+|internal\s+)*protocol\s+([A-Za-z_]\w*)/, kind: 'interface' },
];

const DART_RULES: Rule[] = [
  { re: /^\s*class\s+([A-Z]\w*)/, kind: 'class' },
  { re: /^\s*abstract\s+class\s+([A-Z]\w*)/, kind: 'class' },
  { re: /^\s*(?:enum|mixin)\s+([A-Z]\w*)/, kind: 'enum' },
  { re: /^\s*(?:void|int|double|String|bool|Future<[^>]*>|dynamic|[\w<>?]+)\s+([a-z]\w*)\s*\([^;]*\)\s*(?:async\s*)?\{/, kind: 'function' },
];

const EX_RULES: Rule[] = [
  { re: /^\s*defmodule\s+([A-Z][\w.]*)/, kind: 'module' },
  { re: /^\s*defp?\s+([a-z_]\w*[?!]?)/, kind: 'function' },
];

const SCALA_RULES: Rule[] = [
  { re: /^\s*(?:final\s+|sealed\s+|abstract\s+|case\s+)*class\s+([A-Za-z_]\w*)/, kind: 'class' },
  { re: /^\s*(?:sealed\s+)?trait\s+([A-Za-z_]\w*)/, kind: 'trait' },
  { re: /^\s*(?:case\s+)?object\s+([A-Za-z_]\w*)/, kind: 'module' },
  { re: /^\s*def\s+([A-Za-z_]\w*)/, kind: 'function' },
];

const C_RULES: Rule[] = [
  { re: /^\s*(?:typedef\s+)?struct\s+([A-Za-z_]\w*)/, kind: 'struct' },
  { re: /^\s*(?:typedef\s+)?enum\s+([A-Za-z_]\w*)/, kind: 'enum' },
  { re: /^\s*class\s+([A-Za-z_]\w*)/, kind: 'class' },
];

/** 按扩展名选规则组；同一文件只跑自己那一组，避免跨语言误判 */
function rulesFor(ext: string): Rule[] {
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return JS_RULES;
    case '.py':
      return PY_RULES;
    case '.go':
      return GO_RULES;
    case '.rs':
      return RS_RULES;
    case '.java':
    case '.kt':
    case '.kts':
      return JVM_RULES;
    case '.cs':
      return CS_RULES;
    case '.php':
      return PHP_RULES;
    case '.rb':
      return RB_RULES;
    case '.swift':
      return SWIFT_RULES;
    case '.dart':
      return DART_RULES;
    case '.ex':
    case '.exs':
      return EX_RULES;
    case '.scala':
      return SCALA_RULES;
    case '.c':
    case '.h':
    case '.cc':
    case '.cpp':
    case '.hpp':
      return C_RULES;
    default:
      return [];
  }
}

/** C/C++ 的函数定义行没有 class/def 之类的关键词，单独用一条保守规则兜住 */
function cFunction(line: string): string | null {
  if (line.includes(';') || line.trim().startsWith('//') || line.trim().startsWith('#')) return null;
  const match = /^[A-Za-z_][\w\s*&:<>,]*\s+\*{0,2}([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{?\s*$/.exec(line);
  if (!match) return null;
  const name = match[1];
  if (!name || ['if', 'for', 'while', 'switch', 'return', 'sizeof'].includes(name)) return null;
  return name;
}

/** 抽一个文件里的定义点；纯函数，方便直接拿文本断言 */
export function extractSymbols(relPath: string, text: string): SymbolEntry[] {
  const ext = path.extname(relPath).toLowerCase();
  const rules = rulesFor(ext);
  const isC = ['.c', '.h', '.cc', '.cpp', '.hpp'].includes(ext);
  if (!rules.length && !isC) return [];

  const out: SymbolEntry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.length > 400) continue;
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*')) continue;

    let hit = false;
    for (const rule of rules) {
      const match = rule.re.exec(line);
      if (!match) continue;
      const name = match[rule.group ?? 1];
      // 类型/函数名允许单字母（A 类、K 对象），常量名要求 2 字符以上，避免把 `a = 1` 当索引
      const minLength = rule.kind === 'const' ? 2 : 1;
      if (!name || name.length < minLength) continue;
      out.push({ name, kind: rule.kind, relPath, line: i + 1 });
      hit = true;
      break;
    }
    if (hit) continue;

    if (isC) {
      const name = cFunction(line);
      if (name) out.push({ name, kind: 'function', relPath, line: i + 1 });
    }
  }
  return out;
}

function walk(dir: string, root: string, out: string[], state: { files: number; truncated: boolean }): void {
  if (state.files >= MAX_FILES) {
    state.truncated = true;
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(abs, root, out, state);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!CODE_EXT.has(path.extname(entry.name).toLowerCase())) continue;
    if (state.files >= MAX_FILES) {
      state.truncated = true;
      break;
    }
    state.files++;
    out.push(path.relative(root, abs).split(path.sep).join('/'));
  }
}

export function buildSymbolIndex(root: string): SymbolIndex {
  const files: string[] = [];
  const state = { files: 0, truncated: false };
  walk(root, root, files, state);

  const entries: SymbolEntry[] = [];
  for (const rel of files) {
    if (entries.length >= MAX_ENTRIES) {
      state.truncated = true;
      break;
    }
    let text = '';
    try {
      const stat = fs.statSync(path.join(root, rel));
      if (stat.size > MAX_FILE_BYTES) continue;
      text = fs.readFileSync(path.join(root, rel), 'utf8');
    } catch {
      continue;
    }
    for (const entry of extractSymbols(rel, text)) {
      entries.push(entry);
      if (entries.length >= MAX_ENTRIES) break;
    }
  }

  return { entries, files: state.files, truncated: state.truncated, builtAt: Date.now() };
}

/**
 * 搜索排序：完全同名 → 前缀命中 → 子串命中；同级按名字长度与路径字典序，
 * 这样 `foo` 不会排在 `foobar` 后面。
 */
export function searchSymbols(index: SymbolIndex, query: string, limit = 50): SymbolEntry[] {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return [];
  const exact: SymbolEntry[] = [];
  const prefix: SymbolEntry[] = [];
  const partial: SymbolEntry[] = [];
  for (const entry of index.entries) {
    const name = entry.name.toLowerCase();
    if (name === q) exact.push(entry);
    else if (name.startsWith(q)) prefix.push(entry);
    else if (name.includes(q)) partial.push(entry);
  }
  const byName = (a: SymbolEntry, b: SymbolEntry) =>
    a.name.length - b.name.length || a.name.localeCompare(b.name) || a.relPath.localeCompare(b.relPath) || a.line - b.line;
  return [...exact.sort(byName), ...prefix.sort(byName), ...partial.sort(byName)].slice(0, Math.max(1, limit));
}

/** 带指纹缓存的索引：同一个 root 只在文件数量/最新 mtime 变化时重建 */
export class SymbolStore {
  private cache: { root: string; index: SymbolIndex; stamp: string } | null = null;

  constructor(private readonly root: string) {}

  /** 用「文件数 + 最新 mtime」当指纹，够便宜也够灵敏 */
  private stampOf(): string {
    let newest = 0;
    let count = 0;
    const walk = (dir: string): void => {
      if (count > MAX_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!entry.isFile() || !CODE_EXT.has(path.extname(entry.name).toLowerCase())) continue;
        count++;
        try {
          const mtime = fs.statSync(abs).mtimeMs;
          if (mtime > newest) newest = mtime;
        } catch {
          // 文件刚被删，忽略这一条
        }
      }
    };
    walk(this.root);
    return `${count}:${Math.round(newest)}`;
  }

  get(force = false): SymbolIndex {
    const stamp = this.stampOf();
    if (!force && this.cache && this.cache.root === this.root && this.cache.stamp === stamp) return this.cache.index;
    const index = buildSymbolIndex(this.root);
    this.cache = { root: this.root, index, stamp };
    return index;
  }

  search(query: string, limit = 50): { hits: SymbolEntry[]; files: number; truncated: boolean } {
    const index = this.get();
    return { hits: searchSymbols(index, query, limit), files: index.files, truncated: index.truncated };
  }
}
