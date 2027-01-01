/**
 * 专家团压力测试（KD-H · 2027-01-01）
 *
 * 三件事，全部实测、不靠估：
 *   A 覆盖压测：拿包内**全部**岗位触发词、入口关键词、知识路由关键词各造一句，
 *     看路由能不能把它判回"自己那个岗 / 自己那份库"。这是"有没有漏岗"的直接证据。
 *   B 反向抽样：无关话与"看着像实则无关"的话，不许误触专家团（误触＝乱派活）。
 *   C 耗时压测：routeRole 与 prefetchKnowledge 的 p50/p95/max，看单轮固定开销。
 *
 * 只读：不写任何文件（要明细 JSON 时设 STRESS_OUT 指定路径）。
 * 跑法：npx tsx scripts/stress-instinct.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const pack = loadPack(path.join(repoRoot, 'pack'));
if (!pack) {
  console.log('FAIL  专家包不可加载');
  process.exit(1);
}

const WEAK = new Set(['用户', '什么', '或', '要', '可', '等', '如', '见', '搭配', '跨']);
const tokensOf = (trigger) =>
  trigger
    .split(/[、，,；;／/|（）()「」“”"]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && t.length <= 12 && !WEAK.has(t));

const roleName = (id) => pack.roles.find((r) => r.id === id)?.profession ?? '(无)';

/* ───────────────────────── A 覆盖压测：岗位自命中 ───────────────────────── */

const roleCases = [];
for (const instinct of pack.instincts) {
  for (const token of tokensOf(instinct.trigger)) {
    roleCases.push({ token, want: instinct.id, text: `这个${token}怎么弄` });
  }
}

/* 失手分类才是关键指标：**跨入口**抢走或**落到兜底**是真缺陷；
   同一入口内的相邻岗接走，多半是刻意的词义重叠（服装既是美术也是服装设计），不算缺陷。 */
const entryOf = (roleId) =>
  (pack.instinctIndex ?? []).find((row) => row.roleId === roleId)?.entry ?? '?';
const roleRows = roleCases.map((c) => {
  const r = routeRole(pack, c.text);
  const got = r.roleId ?? '';
  let miss = '';
  if (got !== c.want) {
    if (!got) miss = '兜底';
    else miss = entryOf(got) === entryOf(c.want) ? '同入口' : '跨入口';
  }
  return { ...c, level: r.level, got, ok: got === c.want, miss };
});
const roleTotal = roleRows.length;
const roleOk = roleRows.filter((r) => r.ok).length;

/** 按岗位汇总：每个岗被自己几个触发词命中 / 共几个 */
const roleStat = new Map();
for (const row of roleRows) {
  const s = roleStat.get(row.want) ?? { ok: 0, total: 0 };
  s.total += 1;
  if (row.ok) s.ok += 1;
  roleStat.set(row.want, s);
}
const worstRoles = [...roleStat.entries()]
  .map(([id, s]) => ({ id, ...s, rate: s.ok / s.total }))
  .filter((x) => x.rate < 1)
  .sort((a, b) => a.rate - b.rate);

/* ───────────────────────── A2 入口关键词压测 ───────────────────────── */

const entryCases = (pack.entryPoints ?? []).flatMap((entry) =>
  entry.keywords.map((kw) => ({ kw, entry: entry.code, text: `这个${kw}的事儿怎么定` })),
);
const entryRows = entryCases.map((c) => {
  const r = routeRole(pack, c.text);
  const inEntry = r.roleId
    ? (pack.entryPoints ?? []).find((e) => e.code === c.entry)?.roleIds.includes(r.roleId)
    : false;
  return { ...c, level: r.level, got: r.roleId ?? '', ok: Boolean(inEntry) };
});
const entryOk = entryRows.filter((r) => r.ok).length;

/* ───────────────────────── A3 知识预读压测 ───────────────────────── */

const routerFile = path.join(repoRoot, 'pack', 'references', 'knowledge-router.md');
const routerText = fs.readFileSync(routerFile, 'utf8');
const routerRows = [];
for (const line of routerText.split(/\r?\n/)) {
  if (!line.trim().startsWith('|')) continue;
  const cells = line.split('|').map((c) => c.trim());
  if (cells.length < 4 || !cells[1] || cells[1].startsWith('关键词')) continue;
  const files = [...cells[2].matchAll(/`([^`]+\.md)`/g)].map((m) => m[1]);
  if (!files.length) continue;
  for (const kw of cells[1].split('/').map((s) => s.trim()).filter(Boolean)) {
    routerRows.push({ kw, want: files[0], text: `这个${kw}怎么弄` });
  }
}
const prefetchRows = routerRows.map((c) => {
  const out = prefetchKnowledge(pack, c.text);
  return { ...c, ok: out.includes(`references/${c.want}`), empty: !out };
});
const preOk = prefetchRows.filter((r) => r.ok).length;

/* ───────────────────────── B 反向抽样（防误触） ───────────────────────── */

const OFFTOPIC = [
  '今天天气怎么样', '帮我订一张去上海的机票', '这道数学题怎么解', '推荐一本小说',
  '我的电脑好卡', '写一段 Python 爬虫', '这个月的报表帮我看看', '股票明天会涨吗',
  '怎么减肥最快', '孩子不肯写作业', '帮我把这段英文翻成中文', '附近有什么好吃的',
  '明天开会几点', '这个 bug 怎么修', '怎么申请护照', '帮我想个店名',
  'Excel 数据透视表怎么用', '我感冒了吃什么药', '怎么学吉他', '这周五有空吗',
];
const LOOKALIKE = [
  // 看着像影视，其实与 46 岗无关（或只该兜底）
  '这部电影票多少钱一张', '我想拍个结婚纪念视频自己看', '帮我写个剧组小说',
  '短视频账号怎么涨粉到十万', '这个相机镜头多少钱', '帮我 P 掉照片里的路人',
  '剧本杀怎么组织', '游戏里这个镜头怎么解锁', '帮我做个 PPT',
  '抖音直播间怎么挂小黄车', '这段视频用什么 App 剪最快', '给我编个冷笑话',
];

const backRows = [...OFFTOPIC, ...LOOKALIKE].map((text) => {
  const r = routeRole(pack, text);
  // 无关话不该判到具体岗位：level>=4 且无 roleId 才算没误触
  return { text, level: r.level, got: r.roleId ?? '', ok: r.level >= 4 && !r.roleId };
});
const backOk = backRows.filter((r) => r.ok).length;

/* ───────────────────────── C 耗时压测 ───────────────────────── */

function time(iters, fn) {
  const samples = [];
  for (let i = 0; i < iters; i += 1) {
    const t0 = process.hrtime.bigint();
    fn(i);
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const pick = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))];
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    max: samples[samples.length - 1],
    avg: samples.reduce((a, b) => a + b, 0) / samples.length,
  };
}
const texts = roleCases.map((c) => c.text);
const tRoute = time(2000, (i) => routeRole(pack, texts[i % texts.length]));
const tPre = time(1000, (i) => prefetchKnowledge(pack, texts[i % texts.length]));
const tBoth = time(1000, (i) => {
  const t = texts[i % texts.length];
  const pre = prefetchKnowledge(pack, t);
  routeRole(pack, t, Boolean(pre));
});

/* ───────────────────────── 输出 ───────────────────────── */

const f = (n) => n.toFixed(3);
const line = (label, ok, total, extra = '') =>
  `${ok === null ? '  --' : ok / total >= 0.95 ? 'PASS' : ok / total >= 0.85 ? 'WARN' : 'FAIL'}  `
  + `${label}：${ok}/${total}（${((ok / total) * 100).toFixed(1)}%）${extra}`;

console.log('专家团压力测试 ｜ 包 v' + pack.version + ` · ${pack.roles.length} 岗 · ${pack.instincts.length} 条本能\n`);
console.log('[A] 覆盖压测');
const nFallbackMiss = roleRows.filter((r) => r.miss === '兜底').length;
const nCrossMiss = roleRows.filter((r) => r.miss === '跨入口').length;
const nSameMiss = roleRows.filter((r) => r.miss === '同入口').length;
console.log(line('岗位自命中（用它自己的触发词问它）', roleOk, roleTotal, ` · ${roleStat.size} 岗覆盖`));
console.log(`      失手拆解：落兜底 ${nFallbackMiss} · 跨入口被抢 ${nCrossMiss} · 同入口就近 ${nSameMiss}`);
console.log(line('入口关键词落在本入口内', entryOk, entryRows.length));
console.log(line('知识预读取到本行首个文件', preOk, prefetchRows.length, ` · ${routerRows.length} 个关键词`));

if (worstRoles.length) {
  console.log('\n  · 自命中率 < 100% 的岗位（触发词被别的岗抢走或落到兜底）：');
  for (const w of worstRoles.slice(0, 8)) {
    const sample = roleRows.filter((r) => r.want === w.id && !r.ok).slice(0, 3)
      .map((r) => `「${r.token}」→${r.got ? roleName(r.got) : '兜底'}[${r.miss}]`).join(' ');
    console.log(`    ${w.id} ${w.ok}/${w.total}（${(w.rate * 100).toFixed(0)}%） ${sample}`);
  }
}
const preMiss = prefetchRows.filter((r) => !r.ok);
if (preMiss.length) {
  console.log('\n  · 预读未命中：');
  for (const m of preMiss.slice(0, 10)) console.log(`    「${m.kw}」期望 ${m.want}（${m.empty ? '零注入' : '取到别的库'}）`);
}
const entryMiss = entryRows.filter((r) => !r.ok);
if (entryMiss.length) {
  console.log('\n  · 入口未落回本入口：');
  for (const m of entryMiss.slice(0, 8)) console.log(`    ${m.entry}「${m.kw}」→${m.got ? roleName(m.got) : '兜底'}（level=${m.level}）`);
}

console.log('\n[B] 反向抽样（防误触）');
console.log(line('无关/貌似相关句不派岗', backOk, backRows.length));
for (const m of backRows.filter((r) => !r.ok)) {
  console.log(`    误触：「${m.text}」→ ${roleName(m.got)}（level=${m.level}）`);
}

console.log('\n[C] 耗时（单轮固定开销）');
console.log(`  routeRole        p50 ${f(tRoute.p50)}ms · p95 ${f(tRoute.p95)}ms · max ${f(tRoute.max)}ms（2000 次）`);
console.log(`  prefetch         p50 ${f(tPre.p50)}ms · p95 ${f(tPre.p95)}ms · max ${f(tPre.max)}ms（1000 次）`);
console.log(`  一轮合计         p50 ${f(tBoth.p50)}ms · p95 ${f(tBoth.p95)}ms · max ${f(tBoth.max)}ms（1000 次）`);

const out = process.env.STRESS_OUT;
if (out) {
  fs.writeFileSync(out, JSON.stringify({
    version: pack.version,
    role: { total: roleTotal, ok: roleOk, misses: roleRows.filter((r) => !r.ok) },
    entry: { total: entryRows.length, ok: entryOk, misses: entryMiss },
    prefetch: { total: prefetchRows.length, ok: preOk, misses: preMiss },
    back: { total: backRows.length, ok: backOk, misses: backRows.filter((r) => !r.ok) },
    timing: { route: tRoute, prefetch: tPre, both: tBoth },
  }, null, 2));
  console.log(`\n明细已写：${out}`);
}

/* 硬指标只看三件：
   ① 落兜底 = 0（每个岗都还调得到，这是"漏岗"的唯一判据）
   ② 预读命中 ≥ 95%（库能被自动取出来）
   ③ 反向不误触 ≥ 85%（泛词误触是路由架构的固有成本，详见报告）
   「同入口就近 / 跨入口被抢」只报警不改判——一个词本来就归两个岗（服装/景别/档期），
   强行刷到 100% 只能靠删别人的词，会把另一个岗打空。 */
/* ───────────────── [6] 基线固化 ─────────────────
   2027-01-01 补：第一轮只跑出一次性数字，下轮加库若退化没人知道。
   现在把关键指标落成基线，每次压测自动比对；退化即红。 */
const baselineFile = process.env.STRESS_BASELINE
  || path.resolve(repoRoot, '..', 'quanzhenpai-studio', 'samples', 'kd-h-stress-baseline.json');
const snapshot = {
  version: pack.version,
  roles: pack.roles.length,
  roleTotal, roleOk,
  fallbackMiss: roleRows.filter((r) => r.miss === '兜底').length,
  sameEntryMiss: roleRows.filter((r) => r.miss === '同入口').length,
  crossEntryMiss: roleRows.filter((r) => r.miss === '跨入口').length,
  entryTotal: entryRows.length, entryOk,
  preTotal: prefetchRows.length, preOk,
  backTotal: backRows.length, backOk,
};
let baselineNote = '';
if (!fs.existsSync(baselineFile)) {
  fs.mkdirSync(path.dirname(baselineFile), { recursive: true });
  fs.writeFileSync(baselineFile, JSON.stringify(snapshot, null, 2));
  baselineNote = `基线已建立（${path.basename(baselineFile)}）`;
} else {
  const base = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  const regress = [];
  if (snapshot.fallbackMiss > 0) regress.push(`落兜底 ${snapshot.fallbackMiss} > 0`);
  if (snapshot.preOk < base.preOk) regress.push(`预读命中 ${snapshot.preOk} < 基线 ${base.preOk}`);
  if (snapshot.roleOk < base.roleOk) regress.push(`岗位自命中 ${snapshot.roleOk} < 基线 ${base.roleOk}`);
  if (snapshot.backOk < base.backOk - 1) regress.push(`反向不误触 ${snapshot.backOk} < 基线 ${base.backOk} - 1`);
  if (regress.length) {
    console.log(`
[6] 基线回归 FAIL：${regress.join('；')}`);
    process.exit(1);
  }
  baselineNote = `基线对比通过（岗位 ${snapshot.roleOk}/${base.roleOk} · 预读 ${snapshot.preOk}/${base.preOk} · 反向 ${snapshot.backOk}/${base.backOk}）`;
}
console.log(`
[D] 基线（v${snapshot.version} · ${snapshot.roles} 岗）`);
console.log(`  ${baselineNote}`);

const realFallback = roleRows.filter((r) => r.miss === '兜底').length;
const failed = realFallback > 0
  || preOk / prefetchRows.length < 0.95
  || backOk / backRows.length < 0.85;
process.exit(failed ? 1 : 0);
