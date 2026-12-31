import fs from 'node:fs';
import path from 'node:path';
import { resolveInRoot } from '../safety.js';
import type { AgentTool } from './types.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  'coverage',
  '.cache',
  '__pycache__',
  '.venv',
  'target',
]);

const MAX_FILE_BYTES = 1024 * 1024;

function display(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/') || '.';
}

export const listDirTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录内容（子目录以 / 结尾，文件附带大小）。路径相对工作区根目录。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: '目录路径，默认为 "."' } },
      },
    },
  },
  async run(args, ctx) {
    const abs = resolveInRoot(ctx.root, String(args.path ?? '.'), 'ro');
    const entries = fs.readdirSync(abs, { withFileTypes: true }).slice(0, 300);
    if (entries.length === 0) return '(空目录)';
    return entries
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((entry) => {
        if (entry.isDirectory()) return `${entry.name}/`;
        let size = 0;
        try {
          size = fs.statSync(path.join(abs, entry.name)).size;
        } catch {
          size = 0;
        }
        return `${entry.name}\t${size}B`;
      })
      .join('\n');
  },
};

export const readFileTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文本文件，返回带行号的内容。大文件请用 offset/limit 分段读取。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          offset: { type: 'number', description: '起始行（从 0 开始），默认 0' },
          limit: { type: 'number', description: '读取行数，默认 400，最大 800' },
        },
        required: ['path'],
      },
    },
  },
  async run(args, ctx) {
    const abs = resolveInRoot(ctx.root, String(args.path), 'ro');
    const stat = fs.statSync(abs);
    if (stat.isDirectory()) return '这是一个目录，请使用 list_dir。';
    if (stat.size > MAX_FILE_BYTES) return `文件过大（${stat.size}B），请用 search 定位后再分段读取。`;

    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const offset = Math.max(0, Number(args.offset ?? 0) || 0);
    const limit = Math.min(800, Math.max(1, Number(args.limit ?? 400) || 400));
    const slice = lines.slice(offset, offset + limit);
    const body = slice.map((line, i) => `${offset + i + 1}\t${line}`).join('\n');
    const more = offset + limit < lines.length ? `\n...(共 ${lines.length} 行，可用 offset=${offset + limit} 继续读)` : '';
    const result = body + more;

    // D9：同一次运行里重复读同一份未变化的文件，不再整段回灌（多步编排最容易在这里重复付费）
    if (ctx.readCache) {
      const key = `${abs}#${offset}:${limit}`;
      const seen = ctx.readCache.get(key);
      if (seen && seen.size === stat.size && seen.mtimeMs === stat.mtimeMs) {
        return `【未变化】${display(ctx.root, abs)} 自上次读取后没有改动（${stat.size} 字节）；内容与上文一致，无需重复读取。`;
      }
      ctx.readCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs });
    }
    return result;
  },
};

export const searchTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'search',
      description: '在仓库内按正则搜索文件内容，返回 文件:行号:内容。用于定位代码位置。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'JavaScript 正则表达式' },
          path: { type: 'string', description: '搜索起点目录，默认 "."' },
          ignore_case: { type: 'boolean', description: '是否忽略大小写' },
        },
        required: ['pattern'],
      },
    },
  },
  async run(args, ctx) {
    const pattern = String(args.pattern ?? '');
    if (!pattern) return '缺少 pattern 参数。';
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, args.ignore_case ? 'i' : '');
    } catch (err) {
      return `正则表达式非法：${(err as Error).message}`;
    }

    const start = resolveInRoot(ctx.root, String(args.path ?? '.'), 'ro');
    const hits: string[] = [];
    let visited = 0;

    const walk = (dir: string): void => {
      if (hits.length >= 80 || visited >= 3000) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (hits.length >= 80 || visited >= 3000) return;
        if (SKIP_DIRS.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        visited++;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.size > 512 * 1024) continue;
        let text: string;
        try {
          text = fs.readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        if (text.includes('\u0000')) continue;
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < 80; i++) {
          if (regex.test(lines[i])) {
            hits.push(`${display(ctx.root, full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
          }
        }
      }
    };

    walk(start);
    if (hits.length === 0) return `未找到匹配 "${pattern}" 的内容（已扫描 ${visited} 个文件）。`;
    return hits.join('\n') + (hits.length >= 80 ? '\n...(结果已截断，请缩小搜索范围)' : '');
  },
};

export const writeFileTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入整个文件（覆盖）。仅用于新建文件或整体重写，局部修改请用 edit_file。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          content: { type: 'string', description: '完整文件内容' },
        },
        required: ['path', 'content'],
      },
    },
  },
  risk(args) {
    return `写入文件 ${args.path}（${String(args.content ?? '').length} 字符）`;
  },
  async run(args, ctx) {
    const abs = resolveInRoot(ctx.root, String(args.path), 'rw');
    const content = String(args.content ?? '');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    return `已写入 ${display(ctx.root, abs)}（${content.split(/\r?\n/).length} 行）`;
  },
};

export const editFileTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        '在文件中做精确替换。old_string 必须与文件内容完全一致（含缩进），且默认要求在文件中唯一。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径' },
          old_string: { type: 'string', description: '被替换的原文，需唯一' },
          new_string: { type: 'string', description: '替换后的内容' },
          replace_all: { type: 'boolean', description: '是否替换全部匹配项' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  risk(args) {
    return `修改文件 ${args.path}`;
  },
  async run(args, ctx) {
    const abs = resolveInRoot(ctx.root, String(args.path), 'rw');
    const oldStr = String(args.old_string ?? '');
    const newStr = String(args.new_string ?? '');
    if (!oldStr) return 'old_string 不能为空。';

    const original = fs.readFileSync(abs, 'utf8');
    const count = original.split(oldStr).length - 1;
    if (count === 0) return '未找到 old_string。请先 read_file 确认原文（注意缩进与换行）。';
    if (count > 1 && !args.replace_all) {
      return `old_string 在文件中出现 ${count} 次，请补充上下文使其唯一，或设置 replace_all=true。`;
    }

    const next = args.replace_all ? original.split(oldStr).join(newStr) : original.replace(oldStr, newStr);
    fs.writeFileSync(abs, next, 'utf8');
    return `已修改 ${display(ctx.root, abs)}，替换 ${count} 处。`;
  },
};
