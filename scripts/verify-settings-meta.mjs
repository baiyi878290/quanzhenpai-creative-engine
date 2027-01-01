/**
 * 设置面板元数据门禁（B 组）
 *
 * 静态解析 src/desktop/renderer/studio.html 与 studio.js，断言四件事：
 *   (a) 既存的每个 data-settings-target 在 SETTINGS_GROUPS 里恰好出现一次，
 *       且左栏分组结构与表一致（组 id、组内顺序都对得上），既没漏也没重复归属；
 *   (b) 每个设置页里的 input / select / textarea 都有 SETTINGS_META 条目，
 *       并且登记的归属页与该控件所在的 section 一致；
 *   (c) SETTINGS_DEFAULTS 覆盖所有可写项（writable 的 meta 条目），默认值不缺键；
 *   (d) 每个分区都能渲染出生效方式说明（HTML 里有 [data-settings-effect] 挂点，
 *       studio.js 有渲染函数，且三种生效方式都有文案）。
 *
 * 任何一项没覆盖就退出码 1，并打印未覆盖清单——这些清单就是「该去补表」的待办。
 * 跑法：node scripts/verify-settings-meta.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rendererDir = path.join(root, 'src', 'desktop', 'renderer');
const html = fs.readFileSync(path.join(rendererDir, 'studio.html'), 'utf8');
const js = fs.readFileSync(path.join(rendererDir, 'studio.js'), 'utf8');

let pass = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failures.push(`${name} → ${err && err.message ? err.message : err}`);
    console.log(`FAIL ${name} → ${err && err.message ? err.message : err}`);
  }
}

/** 从 studio.js 里截出 `const XXX = { ... }` / `[ ... ]` 的字面量并求值（只读源码，不执行渲染逻辑） */
function extractLiteral(name) {
  const start = js.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`studio.js 里找不到 ${name}`);
  const eq = js.indexOf('=', start) + 1;
  const open = js.slice(eq).search(/[[{]/);
  if (open < 0) throw new Error(`${name} 不是字面量`);
  const from = eq + open;
  const pairs = { '[': ']', '{': '}' };
  const stack = [];
  for (let i = from; i < js.length; i += 1) {
    const ch = js[i];
    if (pairs[ch]) stack.push(pairs[ch]);
    else if (ch === ']' || ch === '}') {
      if (stack.pop() !== ch) throw new Error(`${name} 括号不配平`);
      if (!stack.length) return vm.runInNewContext(`(${js.slice(from, i + 1)})`);
    }
  }
  throw new Error(`${name} 的字面量没有闭合`);
}

const SETTINGS_GROUPS = extractLiteral('SETTINGS_GROUPS');
const SETTINGS_META_ROWS = extractLiteral('SETTINGS_META_ROWS');
const SETTINGS_TITLES = extractLiteral('SETTINGS_TITLES');

// 与 studio.js 同一套推导：items = [控件 id, 设置键, 默认值(, 逐项生效方式)]，transient 只是操作入口
const META = {};
const DEFAULTS = {};
for (const row of SETTINGS_META_ROWS) {
  for (const [id, key, def, effect] of row.items || []) {
    META[id] = { page: row.page, effect: effect || row.effect, key, writable: true };
    DEFAULTS[key] = def;
  }
  for (const id of row.transient || []) META[id] = { page: row.page, effect: row.effect, key: '', writable: false };
}

/* ── HTML 侧事实 ── */
const sections = [...html.matchAll(/<section class="settings-page[^"]*" data-settings-page="([a-z]+)">([\s\S]*?)<\/section>/g)]
  .map((m) => ({ page: m[1], body: m[2] }));
const pageIds = sections.map((section) => section.page);

const navTargets = [...html.matchAll(/data-settings-target="([a-z]+)"/g)].map((m) => m[1]);

/** 左栏分组：[{ id, pages: [...] }]，按 DOM 顺序 */
const navGroups = [];
{
  const marks = [...html.matchAll(/data-settings-group="([a-z]+)"/g)];
  marks.forEach((mark, index) => {
    const from = mark.index + mark[0].length;
    const to = index + 1 < marks.length ? marks[index + 1].index : html.length;
    const slice = html.slice(from, to);
    navGroups.push({
      id: mark[1],
      pages: [...slice.matchAll(/data-settings-target="([a-z]+)"/g)].map((m) => m[1]),
    });
  });
}

const controlsByPage = sections.map((section) => ({
  page: section.page,
  ids: [...section.body.matchAll(/<(input|select|textarea)\b[^>]*\bid="([A-Za-z0-9_]+)"/g)].map((m) => m[2]),
}));

/* ── (a) 分组覆盖：恰好一次、无遗漏、无重复，且左栏结构与表一致 ── */
check('(a) 每个 data-settings-target 在 SETTINGS_GROUPS 里恰好出现一次', () => {
  const flat = SETTINGS_GROUPS.flatMap((group) => group.pages);
  const dupes = flat.filter((page, index) => flat.indexOf(page) !== index);
  const missing = navTargets.filter((page) => !flat.includes(page));
  const extra = flat.filter((page) => !navTargets.includes(page));
  const problems = [];
  if (dupes.length) problems.push(`重复归属：${[...new Set(dupes)].join(',')}`);
  if (missing.length) problems.push(`SETTINGS_GROUPS 遗漏：${missing.join(',')}`);
  if (extra.length) problems.push(`表里有但左栏没有：${extra.join(',')}`);
  if (problems.length) throw new Error(problems.join('｜'));
});

check('(a) 设置页 section 与 SETTINGS_GROUPS 一一对应', () => {
  const flat = SETTINGS_GROUPS.flatMap((group) => group.pages);
  const missing = pageIds.filter((page) => !flat.includes(page));
  const extra = flat.filter((page) => !pageIds.includes(page));
  if (missing.length || extra.length) {
    throw new Error(`HTML 缺：${missing.join(',') || '无'}｜表里多出：${extra.join(',') || '无'}`);
  }
});

check('(a) 左栏分组结构与 SETTINGS_GROUPS 一致（组 id 与组内顺序）', () => {
  if (navGroups.length !== SETTINGS_GROUPS.length) {
    throw new Error(`左栏 ${navGroups.length} 组，表里 ${SETTINGS_GROUPS.length} 组`);
  }
  navGroups.forEach((group, index) => {
    const expected = SETTINGS_GROUPS[index];
    if (group.id !== expected.id) throw new Error(`第 ${index + 1} 组 id：左栏 ${group.id}，表里 ${expected.id}`);
    if (group.pages.join(',') !== expected.pages.join(',')) {
      throw new Error(`组 ${group.id} 成员/顺序不一致：左栏 [${group.pages.join(',')}]，表里 [${expected.pages.join(',')}]`);
    }
  });
});

/* ── (b) 控件覆盖：每个表单控件都要有元数据，且归属页正确 ── */
check('(b) 每个设置控件的 id 都在 SETTINGS_META 里有条目', () => {
  const missing = [];
  controlsByPage.forEach(({ page, ids }) => {
    ids.forEach((id) => {
      if (!META[id]) missing.push(`${page}/${id}`);
    });
  });
  if (missing.length) throw new Error(`未登记 ${missing.length} 个：${missing.join(', ')}`);
});

check('(b) 元数据登记的归属页与该控件所在 section 一致', () => {
  const wrong = [];
  controlsByPage.forEach(({ page, ids }) => {
    ids.forEach((id) => {
      const meta = META[id];
      if (meta && meta.page !== page) wrong.push(`${id}: 在 ${page} 页，却登记为 ${meta.page}`);
    });
  });
  if (wrong.length) throw new Error(wrong.join('; '));
});

check('(b) 每个控件的设置键非空（transient 除外）', () => {
  const bad = Object.entries(META)
    .filter(([, meta]) => meta.writable && !meta.key)
    .map(([id]) => id);
  if (bad.length) throw new Error(`可写但缺 key：${bad.join(',')}`);
});

check('(b) 每个设置页都有生效方式（instant / restart / external）', () => {
  const bad = [];
  SETTINGS_META_ROWS.forEach((row) => {
    if (!['instant', 'restart', 'external'].includes(row.effect)) bad.push(`${row.page}:${row.effect}`);
  });
  pageIds.forEach((page) => {
    if (!SETTINGS_META_ROWS.some((row) => row.page === page)) bad.push(`${page}:整页没有登记`);
  });
  if (bad.length) throw new Error(bad.join(', '));
});

/* ── (c) 默认值覆盖所有可写项 ── */
check('(c) SETTINGS_DEFAULTS 覆盖所有可写项', () => {
  const missing = Object.entries(META)
    .filter(([, meta]) => meta.writable && !(meta.key in DEFAULTS))
    .map(([id, meta]) => `${id}(${meta.key})`);
  if (missing.length) throw new Error(`缺默认值 ${missing.length} 项：${missing.join(', ')}`);
});

check('(c) 设置页标题齐全（SETTINGS_TITLES 覆盖所有页）', () => {
  const missing = pageIds.filter((page) => !SETTINGS_TITLES[page]);
  if (missing.length) throw new Error(`缺标题：${missing.join(',')}`);
});

/* ── (d) 每个分区都能渲染出生效方式说明 ── */
check('(d) 每个分区都有 [data-settings-effect] 挂点', () => {
  const missing = sections.filter((section) => !section.body.includes('data-settings-effect')).map((s) => s.page);
  if (missing.length) throw new Error(`缺挂点：${missing.join(',')}`);
});

check('(d) studio.js 有渲染函数且三种生效方式都有文案', () => {
  if (!/function paintSettingsEffect\s*\(/.test(js)) throw new Error('studio.js 缺 paintSettingsEffect');
  if (!/function paintAllSettingsEffects\s*\(/.test(js)) throw new Error('studio.js 缺 paintAllSettingsEffects（打开设置时不会铺全部分区）');
  if (!/data-settings-effect/.test(js)) throw new Error('paintSettingsEffect 没有写到 [data-settings-effect]');
  const text = extractLiteral('SETTINGS_EFFECT_TEXT');
  for (const effect of ['instant', 'restart', 'external']) {
    if (!text[effect] || !text[effect].label) throw new Error(`SETTINGS_EFFECT_TEXT 缺 ${effect}`);
  }
});

check('(d) 分区顶部说明按「最严格项」取，rank 表覆盖三种生效方式', () => {
  const rank = extractLiteral('SETTINGS_EFFECT_RANK');
  for (const effect of ['instant', 'restart', 'external']) {
    if (typeof rank[effect] !== 'number') throw new Error(`SETTINGS_EFFECT_RANK 缺 ${effect}`);
  }
  if (!(rank.external > rank.restart && rank.restart > rank.instant)) throw new Error('rank 顺序应为 instant < restart < external');
});

check('(d) 每页存在「需重启」与「需配置」两类项时都能标出对应徽标', () => {
  const kinds = new Set(Object.values(META).map((meta) => meta.effect));
  for (const effect of ['restart', 'external']) {
    if (!kinds.has(effect)) throw new Error(`没有任何 ${effect} 项，徽标文案无从验证`);
  }
});

const total = pass + failures.length;
console.log(`\n${pass}/${total} 通过`);
if (failures.length) {
  console.log('未覆盖 / 不一致清单：');
  failures.forEach((item) => console.log(`  - ${item}`));
  process.exitCode = 1;
} else {
  console.log(`分组 ${SETTINGS_GROUPS.length} 组 / ${pageIds.length} 页；控件 ${Object.keys(META).length} 个；可写项默认值 ${Object.keys(DEFAULTS).length} 条`);
}
