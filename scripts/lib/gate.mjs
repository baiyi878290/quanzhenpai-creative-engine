/**
 * 门禁共用的小工具：把"跳过"和"通过"分开
 *
 * 为什么需要：跳过如果用普通字符串表达（`return '本机没条件，跳过'`），
 * 跑门禁的人只会看到 PASS——等于把"没验"记成了"验过"。
 * 本轮就踩过：PowerShell 笔误让两个用例直接返回跳过文案，却显示 PASS。
 *
 * 约定：check 回调若要跳过，返回 skip('原因')；
 * 执行器用 isSkip(detail) 判断，打印 SKIP 且不计入通过数。
 */

/** 标记本用例跳过（原因必须写清楚，便于判断是真的没条件还是逻辑写错了） */
export function skip(detail) {
  return { skip: true, detail: String(detail || '跳过') };
}

export function isSkip(value) {
  return Boolean(value && typeof value === 'object' && value.skip === true);
}

/** 统一的执行器：PASS / SKIP / FAIL 三态，跳过不计入通过数 */
export async function runChecks(checks, { label = '' } = {}) {
  if (label) console.log(`${label}：${checks.length} 条\n`);
  const failed = [];
  let passed = 0;
  let skipped = 0;
  for (const item of checks) {
    try {
      const detail = await item.fn();
      if (isSkip(detail)) {
        skipped += 1;
        console.log(`SKIP  ${item.name}  — ${detail.detail}`);
        continue;
      }
      passed += 1;
      console.log(`PASS  ${item.name}${detail ? `  — ${detail}` : ''}`);
    } catch (err) {
      failed.push(item.name);
      console.log(`FAIL  ${item.name}  — ${err.message}`);
    }
  }
  const total = checks.length;
  console.log('');
  console.log(`${passed}/${total - skipped} 通过${skipped ? `，跳过 ${skipped}` : ''}${failed.length ? `，失败 ${failed.length}` : ''}`);
  if (failed.length) console.log(`失败项：${failed.join(' / ')}`);
  return { passed, skipped, failed, total };
}
