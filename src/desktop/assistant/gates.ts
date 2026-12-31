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
