/**
 * 校验闭环门禁（P3）
 *
 * 断言「岗位 → 必跑脚本」这张表本身是自洽的：
 *   1. 表里写的每个脚本都必须在 run_pack_script 的白名单里（否则注入的要求根本无法执行）；
 *   2. 岗位块确实带上了强制要求；
 *   3. 缺跑比对与空数组降级不出错。
 * 表写错不会报错，只会让"必须跑"变成一句空话——所以用门禁盯住。
 *
 * 跑法：node scripts/verify-pack-gate.mjs（需 tsx）
 */
import path from 'node:path';
import { loadPack } from '../src/pack/loader.ts';
import { checkHandoff, gateBlock, missingGates, requiredGates } from '../src/desktop/assistant/gates.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { ALLOWED_SCRIPTS } from '../src/tools/pack.ts';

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
if (!pack) {
  console.log(`FAIL  专家包不可加载  — ${packRoot}`);
  process.exit(1);
}

// 从包数据里找一个"配了校验"的岗位，避免把 id 写死
const gatedRole = pack.instincts.find((item) => requiredGates(item.id).length > 0);

check('必跑脚本都在白名单内', () => {
  const gates = [...new Set(pack.instincts.flatMap((item) => requiredGates(item.id)))];
  assert(gates.length > 0, '整张表没有任何岗位配置校验');
  const bad = gates.filter((script) => !ALLOWED_SCRIPTS.has(script));
  assert(!bad.length, `表里有白名单外的脚本：${bad.join('、')}`);
  return `${gates.length} 个：${gates.join('、')}`;
});

check('包内确有岗位绑定校验', () => {
  assert(gatedRole, '没有任何岗位绑定校验，闭环为空转');
  return `${gatedRole.id} → ${requiredGates(gatedRole.id).join('、')}`;
});

check('无校验的岗位返回空数组', () => {
  assert(requiredGates(null).length === 0, '空岗位应返回空数组');
  assert(requiredGates('role-not-in-table').length === 0, '未配置的岗位应返回空数组');
  return '两条均空';
});

check('gateBlock 空数组不给文本', () => {
  assert(gateBlock([]) === '', '空数组应返回空串，不能往上下文里塞废话');
  const text = gateBlock(['check_translation.py']);
  assert(text.includes('check_translation.py'), '注入文本缺脚本名');
  assert(text.includes('不许只解释原因'), '注入文本缺"改到通过"的要求');
  return `${text.length} 字`;
});

check('missingGates 比对正确', () => {
  assert(missingGates(['a.py', 'b.py'], ['a.py']).join() === 'b.py', '应报出 b.py');
  assert(missingGates(['a.py'], ['a.py']).length === 0, '跑过就不该再报');
  return '缺 b.py / 全跑过为空';
});

check('点名该岗时注入必跑校验', () => {
  const role = pack.roles.find((item) => item.id === gatedRole.id);
  const route = routeRole(pack, `让${role.profession}先处理这个`);
  assert(route.level === 1, `期望点名命中 level=1，实际 ${route.level}（${route.reason}）`);
  assert(route.roleId === gatedRole.id, `期望 ${gatedRole.id}，实际 ${route.roleId}`);
  assert(route.block.includes('交付前必跑校验'), '第 1 级注入缺"交付前必跑校验"');
  assert(route.block.includes('run_pack_script'), '注入未指明调用工具');
  return `${route.roleId} · ${route.block.length} 字`;
});

check('未配置校验的岗位不注入该段', () => {
  const plain = pack.instincts.find((item) => requiredGates(item.id).length === 0);
  assert(plain, '所有岗位都配了校验，无法验证负例');
  const role = pack.roles.find((item) => item.id === plain.id);
  const route = routeRole(pack, `让${role.profession}先处理这个`);
  assert(!route.block.includes('交付前必跑校验'), `${plain.id} 不应出现必跑校验段`);
  return plain.id;
});

// ------------------------------------------------- 交接五件套（IP-1 §四）

check('checkHandoff 缺项即不通过（门禁结果是硬规则）', () => {
  const full = {
    owner: 'director',
    inputs: ['剧本 v3'],
    artifacts: ['out/shot-01.mp4'],
    gateResult: '无强制校验',
    downstream: ['qc-supervisor'],
  };
  const pass = checkHandoff(full);
  assert(pass.ok === true, `五件套齐全应通过，实际缺：${pass.missing.join(', ')}`);
  assert(pass.missing.length === 0, '齐全时 missing 应为空数组');

  const noGate = checkHandoff({ ...full, gateResult: '' });
  assert(noGate.ok === false, '缺「门禁结果」必须 ok=false');
  assert(noGate.missing.join() === 'gateResult', `应只报 gateResult，实际 ${noGate.missing.join()}`);

  const bare = checkHandoff({ owner: 'director' });
  assert(bare.ok === false, '只给主责必须 ok=false');
  assert(
    bare.missing.join() === 'inputs,artifacts,gateResult,downstream',
    `缺项名单不对：${bare.missing.join()}`,
  );

  assert(checkHandoff(null).missing.length === 5, '空交接应报满 5 项');
  return `齐全通过 / 缺 ${bare.missing.length} 项：${bare.missing.join('/')}`;
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
