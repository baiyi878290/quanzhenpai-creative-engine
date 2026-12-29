import fs from 'node:fs';
import path from 'node:path';

/** 计划模式：斜杠命令解析、计划文档校验与落盘、提示词。纯函数为主，便于单测。 */

export const NO_PLAN_MARK = '[[NO-PLAN]]';
export const SCOPE_CHANGE_MARK = '[[SCOPE-CHANGE]]';

export const PLAN_USAGE =
  '用法：/plan <要实现的需求>。我会先只读调研并生成计划（保存到项目 .trae/documents），你批准后我再执行并验证。';

/** 计划文档固定六段（中文标题；英文原模板标题作为兼容别名）。 */
export const PLAN_SECTIONS = ['仓库研究', '涉及文件与模块', '实施步骤', '依赖与注意事项', '验证', '风险'] as const;

const SECTION_ALIASES: Record<string, string> = {
  'repository research': '仓库研究',
  'files and modules': '涉及文件与模块',
  'implementation steps': '实施步骤',
  'dependencies and considerations': '依赖与注意事项',
  validation: '验证',
  risks: '风险',
};

const PLAN_COMMAND = /^\s*\/plan(?:\s+([\s\S]*))?$/i;

export interface PlanCommand {
  matched: true;
  /** 需求正文；空字符串表示只输入了 /plan */
  request: string;
}

/** 只在消息开头识别 /plan；出现在句中按普通消息处理。 */
export function parsePlanCommand(text: string): PlanCommand | null {
  const matched = PLAN_COMMAND.exec(String(text ?? ''));
  if (!matched) return null;
  return { matched: true, request: (matched[1] || '').trim() };
}

export function planDirectory(workspace: string): string {
  return path.join(workspace, '.trae', 'documents');
}

/** 需求 → 文件名片段：保留中英文、数字与连字符，最多 24 字。 */
export function planSlug(request: string): string {
  const compact = String(request || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  const slug = compact
    .replace(/\s/g, '-')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'plan';
}

/** 计划文档路径；重名依次追加 -2、-3。 */
export function planDocumentPath(
  workspace: string,
  request: string,
  exists: (candidate: string) => boolean = fs.existsSync,
): string {
  const dir = planDirectory(workspace);
  const base = planSlug(request);
  let candidate = path.join(dir, `${base}_plan.md`);
  let index = 2;
  while (exists(candidate)) {
    candidate = path.join(dir, `${base}-${index}_plan.md`);
    index += 1;
  }
  return candidate;
}

/** 目标文件必须位于 <workspace>/.trae/documents 内，拒绝路径穿越。 */
export function isInsidePlanDirectory(workspace: string, target: string): boolean {
  const dir = path.resolve(planDirectory(workspace));
  const resolved = path.resolve(target);
  const relative = path.relative(dir, resolved);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export interface PlanValidation {
  ok: boolean;
  missing: string[];
  sections: Record<string, string>;
}

/** 校验六段齐全且每段有实际内容。 */
export function validatePlanDocument(content: string): PlanValidation {
  const buffers: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of String(content || '').split(/\r?\n/)) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const raw = heading[1].trim();
      const zh = PLAN_SECTIONS.find((section) => raw === section || raw.startsWith(section));
      current = zh || SECTION_ALIASES[raw.toLowerCase()] || null;
      if (current && !buffers[current]) buffers[current] = [];
      continue;
    }
    if (current) buffers[current].push(line);
  }
  const sections: Record<string, string> = {};
  const missing: string[] = [];
  for (const section of PLAN_SECTIONS) {
    const body = (buffers[section] || []).join('\n').trim();
    if (body) sections[section] = body;
    else missing.push(section);
  }
  return { ok: missing.length === 0, missing, sections };
}

/** 从模型输出中取出计划正文：优先 markdown 代码块，否则整段。 */
export function extractPlanMarkdown(text: string): string {
  const source = String(text || '').trim();
  const fenced = /```(?:markdown|md)?\s*\n([\s\S]*?)```/i.exec(source);
  const body = (fenced ? fenced[1] : source).trim();
  const start = body.search(/^##\s+/m);
  return (start >= 0 ? body.slice(start) : body).trim();
}

/** 原子写入计划文档；路径越界直接抛错。 */
export function writePlanDocument(workspace: string, filePath: string, content: string): { path: string } {
  if (!isInsidePlanDirectory(workspace, filePath)) {
    throw new Error('计划文件必须位于项目 .trae/documents 目录内');
  }
  const target = path.resolve(filePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content.endsWith('\n') ? content : `${content}\n`, 'utf8');
  fs.renameSync(temp, target);
  return { path: target };
}

export function readPlanDocument(workspace: string, target: string): string | null {
  if (!isInsidePlanDirectory(workspace, target)) return null;
  try {
    return fs.readFileSync(target, 'utf8');
  } catch {
    return null;
  }
}

export const PLAN_RESEARCH_PROMPT = [
  '你现在执行「计划模式」的调研与规划阶段：只能只读调查，禁止修改任何文件，禁止执行会改变系统状态的命令。',
  '步骤：',
  '1. 阅读与需求直接相关的代码、配置和文档，确认现有实现、约定与依赖；不要泛泛浏览无关内容。',
  '2. 如存在会改变方案的关键歧义，先向用户提问，不要自行假设。',
  '3. 只输出一份实施计划，使用 Markdown，并严格包含以下六个二级标题（顺序固定，不得增删）：',
  '## 仓库研究',
  '## 涉及文件与模块',
  '## 实施步骤',
  '## 依赖与注意事项',
  '## 验证',
  '## 风险',
  '写作要求：计划是实施辅助文档而非需求规格；每一步按依赖顺序排列且可直接执行，写清改哪个文件、改什么、为什么；不写时间或排期估算；不复述整个代码库。',
  `若该请求属于解释、调查、分析或讨论类（不需要改代码），不要输出计划，直接给出完整回答，并在首行输出 ${NO_PLAN_MARK}。`,
  `若调研后必须扩大范围才能实施，先输出 ${SCOPE_CHANGE_MARK} 并停止，等待用户确认。`,
].join('\n');

export function planRepairPrompt(missing: string[]): string {
  return [
    '上一次输出缺少以下必需小节或小节内容为空：',
    ...missing.map((section) => `- ${section}`),
    '请补全后重新输出完整计划，仍然只包含六个二级标题，且每段都有实质内容；不要输出解释性前言。',
  ].join('\n');
}

export function planExecutePrompt(planPath: string, excerpt: string): string {
  return [
    '用户已批准下列计划，请按计划执行并完成验证。',
    `计划文件：${planPath}`,
    '计划摘要：',
    excerpt,
    '要求：按步骤顺序实施；每完成一步简要说明结果；修改后运行计划「验证」小节中的命令；如实报告失败与未完成项，不得宣称未验证的结果。',
    `若执行中必须偏离计划范围，先输出 ${SCOPE_CHANGE_MARK} 并停止，等待用户再次确认。`,
  ].join('\n');
}
