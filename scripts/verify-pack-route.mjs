/**
 * 五级触发门禁（P2）
 *
 * 断言 routeRole 的分级、命中岗位与注入量上限。分级错不会报错，只会**悄悄少给或多给上下文**，
 * 所以必须用门禁把每一级的边界钉住。
 *
 * 跑法：node scripts/verify-pack-route.mjs（需 tsx 解析 TS）
 * 可用 AGENT_PACK 指定包目录，缺省取与本仓库同级的 quanzhenpai-studio。
 */
import path from 'node:path';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';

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

// 从包内数据取材，避免把岗位 id 写死在测试里（包改版后测试不会假绿）
const lead = pack.roles.find((role) => role.lead);
const namedRole = pack.roles.find((role) => role.profession.length >= 3 && !role.lead);
const instinctWithToken = pack.instincts.find((item) =>
  item.trigger.split(/[、，,；;／/|（）()「」“”"]+/).some((t) => t.trim().length >= 3),
);
const token = instinctWithToken
  ? instinctWithToken.trigger
      .split(/[、，,；;／/|（）()「」“”"]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3)
      .sort((a, b) => b.length - a.length)[0]
  : '';

check('第 1 级：职务点名命中对应岗位', () => {
  const route = routeRole(pack, `让${namedRole.profession}先出个方案`);
  assert(route.level === 1, `期望 level=1，实际 ${route.level}（${route.reason}）`);
  assert(route.roleId === namedRole.id, `期望 ${namedRole.id}，实际 ${route.roleId}`);
  assert(route.block.includes('首产物'), '第 1 级注入缺「首产物」');
  assert(route.block.includes('拒绝条件'), '第 1 级注入缺「拒绝条件」');
  return `${namedRole.id} · ${route.reason}`;
});

check('第 1 级：花名点名同样命中', () => {
  const route = routeRole(pack, `${namedRole.name}，这段你看下`);
  assert(route.level === 1 && route.roleId === namedRole.id, `实际 level=${route.level} role=${route.roleId}`);
  return route.roleId;
});

check('第 2 级：触发词命中', () => {
  assert(token, '包内找不到可用触发词，无法验证第 2 级');
  const route = routeRole(pack, `这个项目${token}怎么处理`);
  assert(route.level <= 2, `期望 level<=2，实际 ${route.level}（${route.reason}）`);
  if (route.level === 2) assert(route.roleId, '第 2 级未给出岗位');
  return `token=「${token}」→ level=${route.level} ${route.roleId ?? ''}`;
});

check('第 3 级：知识库命中只标层级', () => {
  const route = routeRole(pack, '这一段整体怎么把握', true);
  assert(route.level === 3, `期望 level=3，实际 ${route.level}（${route.reason}）`);
  assert(route.block === '', '第 3 级不应重复注入（预读由 prefetchKnowledge 负责）');
  return route.reason;
});

check('第 4 级：有创作语汇无对口岗 → 兜底注入', () => {
  const route = routeRole(pack, '剧组的盒饭要订几份', false);
  assert(route.level === 4, `期望 level=4，实际 ${route.level}（${route.reason}）`);
  assert(route.block.includes(pack.displayName), '兜底注入缺包名');
  assert(route.block.length <= 800, `兜底注入 ${route.block.length} 字，超过 800`);
  return `${route.block.length} 字`;
});

check('第 5 级：无关话题零注入', () => {
  const route = routeRole(pack, '帮我写个 Python 冒泡排序并用 pytest 验证', false);
  assert(route.level === 5, `期望 level=5，实际 ${route.level}（${route.reason}）`);
  assert(route.block === '', '第 5 级必须零注入');
  return route.reason;
});

check('空输入与未挂包都落到第 5 级', () => {
  assert(routeRole(pack, '   ').level === 5, '空输入应为 5');
  assert(routeRole(null, '帮我拆分镜').level === 5, '未挂包应为 5');
  return '两条均 5';
});

check('注入量硬上限', () => {
  const l1 = routeRole(pack, `让${namedRole.profession}先出个方案`);
  const l2 = routeRole(pack, `这个项目${token}怎么处理`);
  assert(l1.block.length <= 1210, `第 1 级 ${l1.block.length} 字，超过上限`);
  assert(l2.block.length <= 910, `第 2 级 ${l2.block.length} 字，超过上限`);
  return `1级 ${l1.block.length} / 2级 ${l2.block.length}`;
});

check('主理人岗位在包内可识别', () => {
  assert(lead, '包内没有 lead 角色');
  assert(pack.instincts.some((i) => i.id === lead.id), '主理人缺少本能定义');
  return `${lead.id} · ${lead.name}`;
});

// ---------------------------------------------------------------- 入口分组（EP-1）

/** 与 route.ts 的 triggerTokens 同口径切词（不滤弱词，作为"无触发词命中"的严格判据） */
const splitTrigger = (instinct) =>
  instinct.trigger
    .split(/[、，,；;／/|（）()「」“”"]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 12);

check('入口分组：6 个入口 / roleIds 合计 46 / 与 roles 一一对应', () => {
  const entries = pack.entryPoints ?? [];
  assert(entries.length === 6, `期望 6 个入口，实际 ${entries.length}`);
  const all = entries.flatMap((entry) => entry.roleIds);
  assert(all.length === 46, `roleIds 合计 ${all.length} 条，期望 46`);
  const dup = [...new Set(all.filter((id, i) => all.indexOf(id) !== i))];
  assert(!dup.length, `重岗：${dup.join(', ')}`);
  const declared = new Set(all);
  const actual = new Set(pack.roles.map((role) => role.id));
  const missing = [...actual].filter((id) => !declared.has(id));
  const ghost = [...declared].filter((id) => !actual.has(id));
  assert(!missing.length, `漏岗：${missing.join(', ')}`);
  assert(!ghost.length, `幽灵岗：${ghost.join(', ')}`);
  return entries.map((entry) => `${entry.code}${entry.name}(${entry.roleIds.length})`).join(' / ');
});

check('入口收窄：入口命中但入口内无触发词 → 第 2 级该入口内首个 P1', () => {
  const sentence = '这项目到底能不能做';
  const hits = (pack.entryPoints ?? []).filter((entry) =>
    entry.keywords.some((word) => sentence.includes(word)),
  );
  assert(
    hits.length === 1,
    `测试句应恰命中 1 个入口，实际 ${hits.map((e) => `${e.code}${e.name}`).join(' / ') || '0 个'}`,
  );
  const entry = hits[0];
  const fired = pack.instincts.flatMap(splitTrigger).filter((t) => sentence.includes(t));
  assert(!fired.length, `测试句意外命中岗位触发词「${fired.join('、')}」，验证不了入口内无命中的分支`);
  const route = routeRole(pack, sentence);
  assert(route.level === 2, `期望 level=2，实际 ${route.level}（${route.reason}）`);
  assert(route.roleId, '第 2 级未给出岗位');
  assert(
    entry.roleIds.includes(route.roleId),
    `roleId ${route.roleId} 不属于入口「${entry.name}」`,
  );
  assert(route.block.includes('首产物'), '第 2 级注入缺「首产物」');
  return `「${sentence}」→ 入口「${entry.name}」→ ${route.roleId}（${route.reason}）`;
});

check('兜底未被入口吃掉：无入口词无触发词 → 仍落第 4 级', () => {
  const sentence = '这个剧组今天吃什么盒饭';
  const hits = (pack.entryPoints ?? []).filter((entry) =>
    entry.keywords.some((word) => sentence.includes(word)),
  );
  assert(!hits.length, `测试句意外命中入口「${hits.map((e) => e.name).join('/')}」`);
  const fired = pack.instincts.flatMap(splitTrigger).filter((t) => sentence.includes(t));
  assert(!fired.length, `测试句意外命中岗位触发词「${fired.join('、')}」，验证不了兜底`);
  const route = routeRole(pack, sentence, false);
  assert(route.level === 4, `期望 level=4，实际 ${route.level}（${route.reason}）`);
  return `「${sentence}」→ level=${route.level} ${route.reason}`;
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
