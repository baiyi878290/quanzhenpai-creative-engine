/**
 * 专家包本能矩阵门禁（P1）
 *
 * 断言 src/pack/loader.ts 能把 references/instinct-matrix.md 解析成
 * 与 plugin.json members 一一对应的结构——这是"岗位本能"能否被机器路由的前提。
 * 解析不出来的后果不是报错，而是**静默少岗**，所以必须用门禁盯住条数。
 *
 * 跑法：node scripts/verify-pack-instinct.mjs
 * 可用 AGENT_PACK 指定包目录，缺省取与本仓库同级的 quanzhenpai-studio。
 */
import path from 'node:path';
import { instinctOf, loadPack } from '../src/pack/loader.ts';

const results = [];
const check = (name, fn) => {
  try {
    const detail = fn();
    results.push({ ok: true, name, detail: detail || '' });
  } catch (error) {
    results.push({ ok: false, name, detail: error.message });
  }
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

const packRoot = process.env.AGENT_PACK || path.resolve('..', 'quanzhenpai-studio');
const pack = loadPack(packRoot);

check('专家包可加载', () => {
  assert(pack, `loadPack 返回 null：${packRoot}`);
  return `${pack.displayName} v${pack.version}`;
});

check('本能矩阵已解析', () => {
  assert(pack.instincts.length > 0, 'instincts 为空（文件缺失或每行列数不是 8）');
  return `${pack.instincts.length} 条`;
});

check('条数与角色数一致', () => {
  assert(
    pack.instincts.length === pack.roles.length,
    `矩阵 ${pack.instincts.length} 条 / 角色 ${pack.roles.length} 个`,
  );
  return `均 ${pack.roles.length}`;
});

check('岗位 id 一一对应', () => {
  const roleIds = new Set(pack.roles.map((r) => r.id));
  const instinctIds = new Set(pack.instincts.map((i) => i.id));
  const missing = [...roleIds].filter((id) => !instinctIds.has(id));
  const extra = [...instinctIds].filter((id) => !roleIds.has(id));
  assert(!missing.length, `矩阵缺岗：${missing.join(', ')}`);
  assert(!extra.length, `矩阵多出：${extra.join(', ')}`);
  return '零缺失零多余';
});

check('优先级取值合法', () => {
  const bad = pack.instincts.filter((i) => !['P0', 'P1', 'P2', 'P3'].includes(i.priority));
  assert(!bad.length, `非法优先级：${bad.map((i) => `${i.id}=${i.priority}`).join(', ')}`);
  return '全部 P0–P3';
});

check('优先级不得全为 P1', () => {
  const p1 = pack.instincts.filter((i) => i.priority === 'P1').length;
  assert(p1 !== pack.instincts.length, '全部岗位都是 P1，优先级形同虚设');
  return `P1 共 ${p1} 个`;
});

check('拒绝条件 / 边界 / 交接非空', () => {
  const empty = pack.instincts.filter((i) => !i.refuse || !i.boundary || !i.handoff);
  assert(!empty.length, `字段为空：${empty.map((i) => i.id).join(', ')}`);
  return '逐岗齐全';
});

check('交接写明去向', () => {
  const bad = pack.instincts.filter((i) => !/[→>]/.test(i.handoff));
  assert(!bad.length, `交接未写去向：${bad.map((i) => i.id).join(', ')}`);
  return '均含 →';
});

check('instinctOf 命中与未命中', () => {
  const first = pack.instincts[0];
  assert(instinctOf(pack, first.id)?.name === first.name, '命中岗位取不到本能');
  assert(instinctOf(pack, 'role-that-does-not-exist') === undefined, '不存在的岗位应返回 undefined');
  return first.id;
});

check('非法目录返回 null 而不抛错', () => {
  assert(loadPack(path.join(packRoot, 'references')) === null, '非包目录应返回 null');
  return 'references/ 被正确判为非包';
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
