/**
 * 双向融合门禁（EC-1 接线）
 *
 * 断言三件事，任何一件失守都说明「专家团能力没真正植入引擎」：
 *   1. loader 能解析 references/engine-capability-index.md（EC-1）且条数达标
 *   2. routeRole 对「引擎动作」类语句能命中能力块，且不影响原有五级语义
 *   3. 能力块里列的工具名必须是真实注册过的工具（防文档写了源码没有）
 *
 * 跑法：npm run verify:fusion（需 tsx 解析 TS）
 * 可用 AGENT_PACK 指定包目录，缺省取 <repo>/pack。
 */
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const packDir = process.env.AGENT_PACK || path.join(root, 'pack');

/** 从全部工具源文件里抽真实工具名（含 native 注入的 computer_* / desktop_*，它们不在 CORE/PACK/APP 里） */
function collectToolNames() {
  const dir = path.join(root, 'src', 'tools');
  const names = new Set();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.ts') || file === 'types.ts') continue;
    const text = readFileSync(path.join(dir, file), 'utf8');
    for (const m of text.matchAll(/name:\s*['"]([a-z][a-z0-9_]*)['"]/g)) {
      if (!['success', 'error', 'ok', 'type', 'value', 'id', 'name'].includes(m[1])) names.add(m[1]);
    }
  }
  return names;
}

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

const pack = loadPack(packDir);
const toolNames = collectToolNames();

check('包已加载', () => {
  assert(pack, `loadPack 返回 null：${packDir}`);
  return `${pack.displayName} v${pack.version}`;
});

check('EC-1 已解析', () => {
  const caps = pack?.engineCapabilities ?? [];
  assert(caps.length >= 20, `能力条数 ${caps.length} < 20，EC-1 未生效或格式不符`);
  return `${caps.length} 条`;
});

check('EC-1 字段完整', () => {
  const caps = pack?.engineCapabilities ?? [];
  const bad = caps.filter((c) => !c.id || !c.name || !c.tools.length || !c.roleId || !c.precheck || !c.fallback);
  assert(!bad.length, `字段缺失：${bad.map((c) => c.id).join(',') || '无'}`);
  return '全部 8 列齐';
});

check('能力工具名真实存在', () => {
  const caps = pack?.engineCapabilities ?? [];
  const unknown = new Set();
  for (const cap of caps) {
    for (const t of cap.tools) {
      if (!toolNames.has(t)) unknown.add(`${cap.id}:${t}`);
    }
  }
  assert(!unknown.size, `工具未注册：${[...unknown].join(', ')}`);
  return `${caps.length} 条能力的工具全部可解析`;
});

check('能力主责岗位真实存在', () => {
  const caps = pack?.engineCapabilities ?? [];
  const roles = new Set((pack?.roles ?? []).map((r) => r.id));
  const bad = caps.filter((c) => c.roleId && !roles.has(c.roleId));
  assert(!bad.length, `岗位不存在：${bad.map((c) => `${c.id}:${c.roleId}`).join(', ')}`);
  return '全部有效';
});

check('引擎动作命中能力块', () => {
  const r = routeRole(pack, '帮我导出成片');
  assert(r.block.includes('【引擎能力】'), `未注入能力块（level=${r.level}, reason=${r.reason}）`);
  return `level=${r.level} ${r.reason}`;
});

check('时间线动作命中能力块', () => {
  const r = routeRole(pack, '这个时间线加个转场');
  assert(r.block.includes('【引擎能力】') || r.level <= 2, `level=${r.level} 未命中能力或岗位`);
  return `level=${r.level} ${r.reason}`;
});

check('点名不受能力级影响', () => {
  const anyRole = pack?.roles?.[0];
  assert(anyRole, '包内无岗位');
  const r = routeRole(pack, `@${anyRole.name} 看一下这个`);
  assert(r.level === 1, `期望 level=1，实际 ${r.level}`);
  return `level=1 命中「${anyRole.name}」`;
});

check('无关语句仍为第 5 级', () => {
  const r = routeRole(pack, '今天天气怎么样');
  assert(r.level === 5, `期望 level=5，实际 ${r.level}`);
  assert(!r.block, '第 5 级不应注入任何内容');
  assert(!r.block.includes('【引擎能力】'), '第 5 级不应注入能力块');
  return 'level=5 零注入';
});

check('未挂包时为第 5 级', () => {
  const r = routeRole(null, '帮我导出成片');
  assert(r.level === 5, `期望 level=5，实际 ${r.level}`);
  return 'pack=null 时安全';
});

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
}
console.log(`\n汇总：${failed.length ? 'FAIL' : 'PASS'}（${results.length - failed.length}/${results.length}）`);
process.exit(failed.length ? 1 : 0);
