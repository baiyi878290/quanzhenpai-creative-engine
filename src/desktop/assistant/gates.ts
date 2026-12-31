/**
 * 岗位 → 交付前必须执行的校验脚本（P3 校验闭环的数据源）
 *
 * 为什么要有这张表：3.105.0 之前 check_translation.py / assert_shot.py 只是"能被调用"，
 * 模型想不起来就不跑，等于没有约束。这里把"哪个岗交付前必须跑哪个脚本"写成数据，
 * 由 route 注入要求、由 runtime 追踪实际调用，缺跑就补一轮。
 *
 * 约束：脚本名必须同时出现在 src/tools/pack.ts 的 ALLOWED_SCRIPTS 里，否则调用会被拒。
 * 门禁 scripts/verify-pack-gate.mjs 会断言这一点，防止表里写了调不动的脚本。
 */
import type { Pack } from '../../pack/loader.js';

const ROLE_GATES: Record<string, string[]> = {
  'prompt-engineer': ['check_translation.py'],
  'storyboard-director': ['assert_shot.py'],
  'qc-supervisor': ['qc_assert.py'],
  'continuity-supervisor': ['check_consistency.py'],
  'colorist': ['check_consistency.py'],
  'teardown-analyst': ['check_golden.py'],
};

/** 该岗交付前必须跑的脚本；无强制要求的岗返回空数组 */
export function requiredGates(roleId: string | null): string[] {
  if (!roleId) return [];
  return ROLE_GATES[roleId] ?? [];
}

/** 注入到岗位块里的强制要求；空数组返回空串，避免往上下文里塞废话 */
export function gateBlock(scripts: string[]): string {
  if (!scripts.length) return '';
  const list = scripts.map((name) => `run_pack_script（script=${name}）`).join('、');
  return [
    `交付前必跑校验：${list}。`,
    '校验不通过就改到通过再交付，不许只解释原因；也不许跳过校验直接给结论。',
  ].join('\n');
}

/** 对照「必须跑」与「实际跑过」，返回缺失清单 */
export function missingGates(required: string[], ran: string[]): string[] {
  const done = new Set(ran);
  return required.filter((name) => !done.has(name));
}

/**
 * 该岗交付前必跑的那个脚本：优先读 II-1（instinct-index.md）的「交前必跑脚本」列，
 * 该列为空 / `—` / 包未挂 II-1 时回落硬编码的 ROLE_GATES。都没有则返回 null。
 */
export function gateScriptForRole(pack: Pack | null, roleId: string | null): string | null {
  if (!roleId) return null;
  const fromIndex = pack?.instinctIndex?.find((row) => row.roleId === roleId)?.gateScript;
  if (fromIndex) return fromIndex;
  return ROLE_GATES[roleId]?.[0] ?? null;
}

/** 交接五件套（IP-1 §四）：主责 / 输入 / 产物路径 / 门禁结果 / 下游前置 */
const HANDOFF_FIELDS = ['owner', 'inputs', 'artifacts', 'gateResult', 'downstream'] as const;

export interface HandoffCheck {
  ok: boolean;
  /** 缺的字段名（按 IP-1 顺序），空数组表示五件套齐全 */
  missing: string[];
}

function isEmptyField(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return !value.trim();
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

/**
 * 校验交接五件套。缺「门禁结果」一律不通过——这是硬规则：
 * 没给门禁结果的交接等于没交代"跑没跑、过没过"，下游无从判断能不能接。
 */
export function checkHandoff(
  payload: Partial<Record<(typeof HANDOFF_FIELDS)[number], unknown>> | null | undefined,
): HandoffCheck {
  const missing = HANDOFF_FIELDS.filter((field) => isEmptyField(payload?.[field]));
  return { ok: missing.length === 0, missing };
}
