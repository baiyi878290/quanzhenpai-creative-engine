/**
 * 项目级长期记忆：<项目>/.trae/memory.md
 *
 * 为什么另开一份文件而不是塞进会话记忆库：会话记忆会随窗口裁剪被压缩掉，
 * 而「角色长什么样、这套衣服是什么、哪台机位拍哪个方向」是整个项目要一直守的设定，
 * 必须落盘在项目里、跨会话可读。分区固定成五块，写入按分区追加，不整段覆盖。
 *
 * 分区内时间倒序：越新的结论越靠近标题，助手每轮注入摘要时先读到的就是最新结论。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool, ToolContext } from './types.js';

const MEMORY_REL = '.trae/memory.md';
const MEMORY_TITLE = '# 项目记忆';

export const MEMORY_SECTIONS = ['角色锚点', '服装与造型', '场景与机位', '决策记录', '待办'] as const;
export type MemorySection = (typeof MEMORY_SECTIONS)[number];

const isSection = (value: string): value is MemorySection =>
  (MEMORY_SECTIONS as readonly string[]).includes(value);

interface SectionBlock {
  name: string;
  lines: string[];
}

/** 摘要注入上限：再长就会挤掉本轮任务本身的上下文 */
const SUMMARY_LIMIT = 1500;
/** 每个分区注入几条：只给最近三条，够模型守住设定又不至于复述整份文档 */
const SUMMARY_PER_SECTION = 3;

function memoryFile(root: string): string {
  return path.join(root, ...MEMORY_REL.split('/'));
}

/** 解析成有序分区块；非标准标题（用户手写的）原样保留在后面，不静默删掉 */
function parseSections(text: string): { blocks: SectionBlock[]; preamble: string[] } {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks: SectionBlock[] = [];
  const preamble: string[] = [];
  let current: SectionBlock | null = null;
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      current = { name: match[1].trim(), lines: [] };
      blocks.push(current);
      continue;
    }
    if (current) current.lines.push(line);
    else preamble.push(line);
  }
  for (const block of blocks) {
    while (block.lines.length && !block.lines[block.lines.length - 1].trim()) block.lines.pop();
    while (block.lines.length && !block.lines[0].trim()) block.lines.shift();
  }
  return { blocks, preamble };
}

/** 渲染：标准分区永远按固定顺序输出（空分区也保留标题），未知分区跟在最后 */
function renderSections(blocks: SectionBlock[], preamble: string[]): string {
  const known = new Map<string, string[]>();
  const extras: SectionBlock[] = [];
  for (const block of blocks) {
    if (isSection(block.name)) known.set(block.name, block.lines);
    else extras.push(block);
  }
  const head = preamble.join('\n').trim() || MEMORY_TITLE;
  const parts: string[] = [head];
  for (const name of MEMORY_SECTIONS) {
    const body = known.get(name) ?? [];
    parts.push(`## ${name}\n${body.length ? body.join('\n') : ''}`);
  }
  for (const block of extras) {
    parts.push(`## ${block.name}\n${block.lines.join('\n')}`);
  }
  return `${parts.join('\n\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

function readRaw(root: string): string {
  const file = memoryFile(root);
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function stampTime(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (raw) return raw.slice(0, 32);
  const now = new Date();
  const pad = (num: number): string => String(num).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function bulletLines(lines: string[]): string[] {
  return lines.filter((line) => /^\s*[-*]\s+/.test(line));
}

function json(value: unknown, limit: number): string {
  const text = JSON.stringify(value, null, 2);
  return text.length <= limit ? text : `${text.slice(0, limit)}\n...(已截断，原始 ${text.length} 字符)`;
}

function requireSection(value: unknown): MemorySection | null {
  const text = String(value ?? '').trim();
  return isSection(text) ? text : null;
}

const SECTION_HINT = `分区只支持：${MEMORY_SECTIONS.join('、')}`;

/* ── 工具 ── */

export const memoryReadTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'memory_read',
      description: [
        '读项目长期记忆 .trae/memory.md（角色锚点 / 服装与造型 / 场景与机位 / 决策记录 / 待办 五个分区）。',
        '什么时候该用：开工前想确认「这个角色的锚点、这套衣服、这个场景的机位」之前定过什么；',
        '或者用户问「上次我们定的设定是什么」。给 section 就只读那一块，不给就返回全部分区。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          section: { type: 'string', description: `可选：只看某个分区（${MEMORY_SECTIONS.join(' / ')}）` },
        },
      },
    },
  },
  async run(args, ctx) {
    const file = memoryFile(ctx.root);
    const raw = readRaw(ctx.root);
    const { blocks } = parseSections(raw);
    const wanted = args.section === undefined || args.section === '' ? null : requireSection(args.section);
    if (args.section !== undefined && args.section !== '' && !wanted) return `无法识别分区「${args.section}」。${SECTION_HINT}`;
    const sections: Record<string, string[]> = {};
    for (const name of MEMORY_SECTIONS) {
      const hit = blocks.find((block) => block.name === name);
      if (!wanted || wanted === name) sections[name] = hit ? hit.lines : [];
    }
    return json({
      ok: true,
      file: MEMORY_REL,
      exists: Boolean(raw),
      chars: raw.length,
      sections,
      ...(wanted ? {} : { extras: blocks.filter((block) => !isSection(block.name)).map((block) => block.name) }),
    }, ctx.maxOutput);
  },
};

export const memoryWriteTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'memory_write',
      description: [
        '整块替换项目记忆里某一个分区的内容（其他分区一字不动）。',
        '什么时候该用：要把某个分区重写成精简版、或清掉已经过期的条目（content 传空字符串即清空该分区）。',
        '只想补一条结论请用 memory_append，别用这个——整块替换会删掉该分区旧内容。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          section: { type: 'string', description: `分区名（${MEMORY_SECTIONS.join(' / ')}）` },
          content: { type: 'string', description: '该分区的完整新内容，一行一条；空字符串表示清空' },
        },
        required: ['section', 'content'],
      },
    },
  },
  risk: (args) => `Agent 要整块改写项目记忆的分区「${String(args.section || '?')}」`,
  async run(args, ctx) {
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能修改项目记忆。';
    const section = requireSection(args.section);
    if (!section) return `无法识别分区「${String(args.section ?? '')}」。${SECTION_HINT}`;
    const content = String(args.content ?? '');
    const raw = readRaw(ctx.root);
    const { blocks, preamble } = parseSections(raw);
    const lines = content.replace(/\r\n/g, '\n').split('\n').filter((line, index, list) => line.trim() || index < list.length - 1);
    const existing = blocks.find((block) => block.name === section);
    if (existing) existing.lines = lines;
    else blocks.push({ name: section, lines });
    const body = renderSections(blocks, preamble);
    atomicWrite(memoryFile(ctx.root), body);
    return json({
      ok: true,
      action: 'memory_write',
      file: MEMORY_REL,
      section,
      entries: bulletLines(lines).length,
      lines: lines.filter((line) => line.trim()).length,
      bytes: Buffer.byteLength(body, 'utf8'),
    }, ctx.maxOutput);
  },
};

export const memoryAppendTool: AgentTool = {
  schema: {
    type: 'function',
    function: {
      name: 'memory_append',
      description: [
        '往项目记忆的某个分区追加一条结论（插在该分区最上面，分区内时间倒序）。',
        '什么时候该用：这一轮定下了新设定（新角色锚点、换了服装、确定机位、拍板了方案、记一条待办）。',
        '只追加不改旧条目：其他分区与同分区历史条目一字不动。text 写结论本身，不要写「已记录」这类空话。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          section: { type: 'string', description: `分区名（${MEMORY_SECTIONS.join(' / ')}）` },
          text: { type: 'string', description: '要追加的结论（一句话）' },
          time: { type: 'string', description: '可选：条目前的时间戳，默认当前本地时间' },
        },
        required: ['section', 'text'],
      },
    },
  },
  risk: (args) => `Agent 要往项目记忆「${String(args.section || '?')}」追加一条`,
  async run(args, ctx) {
    if (ctx.readOnly) return '当前处于只读模式（计划调研），不能修改项目记忆。';
    const section = requireSection(args.section);
    if (!section) return `无法识别分区「${String(args.section ?? '')}」。${SECTION_HINT}`;
    const text = String(args.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return '缺少 text（要记的结论）';
    const entry = `- ${stampTime(args.time)} ${text}`;
    const raw = readRaw(ctx.root);
    const { blocks, preamble } = parseSections(raw);
    const existing = blocks.find((block) => block.name === section);
    if (existing) existing.lines.unshift(entry);
    else blocks.unshift({ name: section, lines: [entry] });
    const body = renderSections(blocks, preamble);
    atomicWrite(memoryFile(ctx.root), body);
    return json({
      ok: true,
      action: 'memory_append',
      file: MEMORY_REL,
      section,
      entry,
      entries: bulletLines(blocks.find((block) => block.name === section)?.lines ?? []).length,
      bytes: Buffer.byteLength(body, 'utf8'),
    }, ctx.maxOutput);
  },
};

export const PROJECT_MEMORY_TOOLS: AgentTool[] = [memoryReadTool, memoryWriteTool, memoryAppendTool];

/* ── 上下文自动加载 ── */

/**
 * 每轮注入用的摘要：每分区最近 N 条（时间倒序即前 N 条），总长压到 SUMMARY_LIMIT 内。
 * 不做语义召回——这一轮只要保证「设定的最新状态」一定在上下文里，
 * 召回留到后续阶段（向量检索需要额外模型，这里刻意不引入）。
 */
export function projectMemorySummary(root: string, opts?: { limit?: number; perSection?: number }): string {
  const raw = readRaw(root);
  if (!raw.trim()) return '';
  const { blocks } = parseSections(raw);
  const perSection = opts?.perSection ?? SUMMARY_PER_SECTION;
  const parts: string[] = [];
  for (const name of MEMORY_SECTIONS) {
    const block = blocks.find((item) => item.name === name);
    const bullets = block ? bulletLines(block.lines) : [];
    if (!bullets.length) continue;
    parts.push(`## ${name}\n${bullets.slice(0, perSection).join('\n')}`);
  }
  if (!parts.length) return '';
  const head = `[项目记忆 ${MEMORY_REL}]（每个分区只给最近 ${perSection} 条，完整内容用 memory_read 查看）`;
  const body = `${head}\n${parts.join('\n')}`;
  const limit = opts?.limit ?? SUMMARY_LIMIT;
  if (body.length <= limit) return body;
  // 超长时保留头部（最新结论在最前面），并明确标注被截断，避免模型以为这就是全部
  return `${body.slice(0, limit)}\n…（项目记忆摘要已截断，共 ${body.length} 字；完整内容请用 memory_read 读取）`;
}
