/**
 * 多模型路由与三阶段编排
 *
 * 规划里的一句话是「规划/编码/审查分别指定模型」，所以这里不引入新的抽象，
 * 只做三件可断言的事：
 *  1. 角色 → 模型：没配就回落到主模型，配了就用配的（四条路由必须可复现）；
 *  2. 阶段 → 任务文本：plan 阶段只要计划，code 阶段拿着计划改代码，review 阶段只看 diff；
 *  3. review 结论 → verdict：认不出来就如实说「没有给出明确结论」，不默认通过。
 *
 * 编排本身（真的去跑模型）在 runtime 里，这里保持纯函数，方便门禁逐条断言。
 */

export type RoleId = 'plan' | 'code' | 'review';

export const ROLE_LABEL: Record<RoleId, string> = {
  plan: '规划',
  code: '编码',
  review: '审查',
};

export interface RoleModels {
  plan?: string;
  code?: string;
  review?: string;
}

/** 角色模型解析：空串/空白视为未配置，回落到主模型 */
export function resolveRoleModel(roles: RoleModels | undefined, fallback: string, role: RoleId): string {
  const picked = String(roles?.[role] ?? '').trim();
  return picked || fallback;
}

/** 把四个角色（含主模型）的最终取值一次算出来，UI 与 runtime 共用同一口径 */
export function resolveAllRoles(roles: RoleModels | undefined, fallback: string): Record<RoleId, string> {
  return {
    plan: resolveRoleModel(roles, fallback, 'plan'),
    code: resolveRoleModel(roles, fallback, 'code'),
    review: resolveRoleModel(roles, fallback, 'review'),
  };
}

export interface StageRequest {
  stage: RoleId;
  label: string;
  model: string;
  task: string;
}

const MAX_PLAN = 1600;
const MAX_DIFF = 6000;

/** 阶段一：只出计划，不给工具，避免它顺手改代码 */
export function planStage(task: string, roles: RoleModels | undefined, fallback: string): StageRequest {
  return {
    stage: 'plan',
    label: ROLE_LABEL.plan,
    model: resolveRoleModel(roles, fallback, 'plan'),
    task: [
      '只做规划，不要修改任何文件，也不要调用工具。',
      `用户任务：${task}`,
      '输出格式：先一行「目标：…」，再给 3-7 条编号步骤，每条一句话，最后一行「风险：…」。',
    ].join('\n'),
  };
}

/** 阶段二：把计划交给编码模型，允许用工具（写入仍然进待审队列） */
export function codeStage(task: string, planText: string, roles: RoleModels | undefined, fallback: string): StageRequest {
  const plan = String(planText ?? '').trim().slice(0, MAX_PLAN);
  return {
    stage: 'code',
    label: ROLE_LABEL.code,
    model: resolveRoleModel(roles, fallback, 'code'),
    task: [
      `用户任务：${task}`,
      plan ? `规划阶段给出的计划（照它执行，发现计划有问题就直接说明并调整）：\n${plan}` : '规划阶段没有给出可用计划，请自行判断后执行。',
      '按计划实施；写文件和改文件仍然走待审队列。',
    ].join('\n'),
  };
}

/** 阶段三：审查模型只看 diff 与任务，不挂工具 */
export function reviewStage(
  task: string,
  patches: Array<{ relPath: string; kind: string; diff: string }>,
  roles: RoleModels | undefined,
  fallback: string,
  codeSummary = '',
): StageRequest {
  const bundle = diffBundle(patches);
  return {
    stage: 'review',
    label: ROLE_LABEL.review,
    model: resolveRoleModel(roles, fallback, 'review'),
    task: [
      `用户任务：${task}`,
      codeSummary ? `编码阶段的说明：\n${String(codeSummary).slice(0, 1000)}` : '',
      bundle ? `本轮暂存的改动：\n${bundle}` : '本轮没有暂存任何代码改动。',
      '请审查这些改动是否解决了任务、有没有明显缺陷。',
      '第一行必须是「结论：通过」或「结论：需修改」，随后最多 5 条要点；不要改代码、不要调用工具。',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** 把补丁摊成一段可读 diff，按文件切块并限制总长度 */
export function diffBundle(patches: Array<{ relPath: string; kind: string; diff: string }>): string {
  if (!patches.length) return '';
  const label: Record<string, string> = { create: '新增', update: '修改', delete: '删除' };
  let out = '';
  for (const patch of patches) {
    const block = `--- ${label[patch.kind] ?? patch.kind} ${patch.relPath}\n${patch.diff}`;
    if (out.length + block.length > MAX_DIFF) {
      out += '\n…（diff 过长已截断）';
      break;
    }
    out += `${block}\n`;
  }
  return out.trim();
}

export type Verdict = 'pass' | 'fail' | 'unknown';

/**
 * 解析审查结论。只认第一行的「结论：通过 / 需修改」，
 * 认不出来就是 unknown——绝不因为没看懂就当成通过。
 */
export function parseReview(text: string): { verdict: Verdict; reason: string } {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const head = lines.slice(0, 3).join('\n');
  if (/结论\s*[:：]\s*(通过|pass|ok)/i.test(head)) return { verdict: 'pass', reason: '审查通过' };
  if (/结论\s*[:：]\s*(需修改|不通过|fail|需要修改|block)/i.test(head)) return { verdict: 'fail', reason: '审查要求修改' };
  return { verdict: 'unknown', reason: '审查没有给出明确结论（第一行应以「结论：通过/需修改」开头）' };
}
