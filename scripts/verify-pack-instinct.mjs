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
import fs from 'node:fs';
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

// ------------------------------------------------- II-1 岗→判据/门禁映射 / PC-1 前置判定

check('II-1 覆盖 46 岗且与 agents/*.md 一致', () => {
  const rows = pack.instinctIndex ?? [];
  assert(rows.length === 46, `II-1 解析出 ${rows.length} 行，期望 46（列数不是 7 的行会被跳过）`);
  const agents = fs
    .readdirSync(path.join(packRoot, 'agents'))
    .filter((file) => file.endsWith('.md'))
    .map((file) => file.slice(0, -3));
  const rowIds = new Set(rows.map((row) => row.roleId));
  const agentIds = new Set(agents);
  const missing = [...agentIds].filter((id) => !rowIds.has(id));
  const extra = [...rowIds].filter((id) => !agentIds.has(id));
  assert(!missing.length, `II-1 缺岗：${missing.join(', ')}`);
  assert(!extra.length, `II-1 多出 agents/ 里没有的岗：${extra.join(', ')}`);
  return `${rows.length} 岗 · 零缺失零多余`;
});

check('II-1 引用的判据ID都在登记表里', () => {
  const registry = fs.readFileSync(path.join(packRoot, 'references', 'judgement-registry.md'), 'utf8');
  const known = new Set(registry.match(/JR-\d{2}-\d{2}/g) ?? []);
  const bad = [];
  for (const row of pack.instinctIndex ?? []) {
    for (const id of row.judgeIds) {
      if (!known.has(id)) bad.push(`${row.roleId}:${id}`);
    }
  }
  assert(!bad.length, `judgement-registry.md 里没有：${bad.join(', ')}`);
  const total = new Set((pack.instinctIndex ?? []).flatMap((row) => row.judgeIds)).size;
  return `${total} 个判据ID全部已登记`;
});

check('II-1 交前必跑脚本都真实存在', () => {
  const gated = (pack.instinctIndex ?? []).filter((row) => row.gateScript);
  assert(gated.length > 0, 'II-1 没有任何岗位配置交前必跑脚本，闭环为空转');
  const bad = gated.filter((row) => !fs.existsSync(path.join(packRoot, 'scripts', row.gateScript)));
  assert(!bad.length, `scripts/ 里没这个文件：${bad.map((row) => `${row.roleId}→${row.gateScript}`).join(', ')}`);
  return `${gated.length} 岗 · ${[...new Set(gated.map((row) => row.gateScript))].join('、')}`;
});

check('PC-1 至少 7 行且 PC1–PC7 齐全', () => {
  const rows = pack.entryPrecheck ?? [];
  assert(rows.length >= 7, `PC-1 解析出 ${rows.length} 行，少于 7（机器块格式变了？）`);
  const codes = new Set(rows.map((row) => row.code));
  const missing = [1, 2, 3, 4, 5, 6, 7].map((n) => `PC${n}`).filter((code) => !codes.has(code));
  assert(!missing.length, `PC-1 缺代号：${missing.join(', ')}`);
  return `${rows.length} 行：${[...codes].join('/')}`;
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
