/** 全崽编排：命令解析 / 自动升级判定 / 步骤校验。只做纯函数判断，不发起模型调用。 */

export interface AgentStep {
  id: string;
  index: number;
  title: string;
  instruction: string;
  role?: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  summary?: string;
  durationMs?: number;
}

export interface AgentPlan {
  task: string;
  steps: AgentStep[];
}

export interface AgentCommand {
  task: string;
}

const MAX_STEPS = 6;
const MAX_INSTRUCTION = 1200;

export const AGENT_USAGE = [
  '用法：/agent <任务描述>',
  '例：/agent 把首页、详情页、设置页都改成暗色主题，并跑一遍构建',
  '全崽会先拆成若干步、排好先后，经你确认后逐步执行，并在会话里跟进每一步进度。',
].join('\n');

/** `/agent` 或 `/super`，大小写不敏感，允许与后续文本之间有空格 */
const AGENT_COMMAND = /^\s*\/(agent|super)\b\s*([\s\S]*)$/i;

export function parseAgentCommand(text: string): AgentCommand | null {
  const match = AGENT_COMMAND.exec(text ?? '');
  if (!match) return null;
  return { task: (match[2] || '').trim() };
}

const QUESTION_ONLY = /(是什么|为什么|怎么回事|怎么理解|解释一下|有什么区别|能不能介绍一下)/;
const MULTI_HINT = /(分几步|拆一下|拆成|一起做|顺便|逐个|依次|先.*再.*最后)/;
const ACTION_WORDS = [
  '建', '创建', '新增', '添加', '改', '修改', '重构', '删除', '移除', '写', '补',
  '接入', '对接', '生成', '迁移', '部署', '测试', '验证', '优化', '修复', '替换',
];

/**
 * 普通对话是否升级为编排。
 * 只在“明显是多交付物、跨步骤”时升级，避免日常小任务被拆碎。
 */
export function shouldAutoUpgrade(
  text: string,
  options: { planCommand?: boolean; attachmentCount?: number } = {},
): boolean {
  const raw = (text ?? '').trim();
  if (!raw) return false;
  if (raw.startsWith('/')) return false;
  if (options.planCommand) return false;
  if ((options.attachmentCount ?? 0) > 0) return false;
  if (QUESTION_ONLY.test(raw)) return false;

  const hits = ACTION_WORDS.filter((word) => raw.includes(word)).length;
  if (MULTI_HINT.test(raw) && hits >= 1) return true;
  return raw.length >= 24 && hits >= 2;
}

export interface AgentPlanValidation {
  ok: boolean;
  missing: string[];
  reason: string;
}

/** 拆解结果校验：1~6 步、标题不重复、指令非空且不过长 */
export function validateAgentPlan(steps: AgentStep[]): AgentPlanValidation {
  const missing: string[] = [];
  if (!steps.length) missing.push('至少 1 个步骤');
  if (steps.length > MAX_STEPS) missing.push(`最多 ${MAX_STEPS} 步`);
  const emptyInstruction = steps.filter((step) => !step.instruction.trim()).length;
  if (emptyInstruction) missing.push(`${emptyInstruction} 个步骤缺少指令`);
  const tooLong = steps.filter((step) => step.instruction.length > MAX_INSTRUCTION).length;
  if (tooLong) missing.push(`${tooLong} 个步骤指令过长`);
  const titles = steps.map((step) => step.title.trim());
  const duplicated = titles.filter((title, index) => titles.indexOf(title) !== index);
  if (duplicated.length) missing.push(`标题重复：${[...new Set(duplicated)].join('、')}`);
  return {
    ok: missing.length === 0,
    missing,
    reason: missing.join('；'),
  };
}

/** 把 planTask 的返回值转成带序号的步骤；状态一律 pending，由执行侧推进 */
export function toAgentSteps(
  subtasks: { title: string; instruction: string; role?: string }[],
): AgentStep[] {
  return subtasks.slice(0, MAX_STEPS).map((item, index) => ({
    id: `step-${index + 1}`,
    index: index + 1,
    title: item.title.trim(),
    instruction: item.instruction.trim(),
    ...(item.role ? { role: item.role } : {}),
    status: 'pending' as const,
  }));
}
