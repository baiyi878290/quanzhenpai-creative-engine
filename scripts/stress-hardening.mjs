/**
 * 专家团加固压测（KD-H 第二轮 · 2027-01-01）
 *
 * 第一轮（stress-instinct.mjs）测的是"路通不通"：覆盖、反向、耗时。
 * 这一轮测的是"会不会塌"：检索层、注入预算、并发缓存、降级、规模。
 *
 *   [2] 检索层：search_knowledge / read_knowledge 在 173 库 72k 行上的耗时与召回
 *   [3] 注入预算：一级/二级 + 预读同时命中时的总字符量与截断行为
 *   [4] 并发缓存：多会话交错时 injectCache 不串会话，键含 pack 版本
 *   [5] 降级：pack 缺失 / 半同步 / 列数错 / 路径穿越 —— 只许"少给"，不许"抛错"
 *   [7] 规模：46 → 200 → 500 → 1000 岗的内存合成包，看加载与路由是否线性
 *
 * 只读真实包；合成包与降级样本都建在系统临时目录，跑完即弃（不写包内文件）。
 * 跑法：npx tsx scripts/stress-hardening.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';
import { InjectCache } from '../src/desktop/assistant/injectCache.ts';
import { searchKnowledgeTool, readKnowledgeTool } from '../src/tools/pack.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const realPackRoot = path.join(repoRoot, 'pack');
const pack = loadPack(realPackRoot);
if (!pack) {
  console.log('FAIL  专家包不可加载');
  process.exit(1);
}

const results = [];
const check = (name, fn) => {
  try {
    results.push({ ok: true, name, detail: fn() || '' });
  } catch (error) {
    results.push({ ok: false, name, detail: error.message });
  }
};
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;
const tmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `qzp-${tag}-`));

/* ───────────────── [2] 检索层 ───────────────── */

/* check() 是同步的，检索工具 run() 是 async，所以异步项单独排一个队列 */
const asyncChecks = [];

asyncChecks.push(['[2] search_knowledge：173 库正则扫描耗时与召回', async () => {
  const queries = ['美学', '符号象征|象征', '过肩', 'Cue Sheet', '景别档', '响度'];
  const rows = [];
  for (const q of queries) {
    const t0 = process.hrtime.bigint();
    const out = await searchKnowledgeTool.run({ keyword: q }, { pack });
    const cost = ms(t0);
    const lines = String(out).split('\n').filter((l) => l.includes('.md:')).length;
    rows.push({ q, cost, hits: lines, empty: /未找到|没有命中/.test(String(out)) });
  }
  const slow = rows.filter((r) => r.cost > 300);
  const miss = rows.filter((r) => r.hits === 0);
  assert(!slow.length, `以下检索超过 300ms：${slow.map((r) => `${r.q}=${r.cost.toFixed(0)}ms`).join('、')}`);
  assert(!miss.length, `以下检索零命中（库里有这个词吗）：${miss.map((r) => r.q).join('、')}`);
  const avg = rows.reduce((a, b) => a + b.cost, 0) / rows.length;
  return `6 查询 · 平均 ${avg.toFixed(1)}ms · 最慢 ${Math.max(...rows.map((r) => r.cost)).toFixed(1)}ms · 命中行 ${rows.map((r) => r.hits).join('/')}`;
}]);

asyncChecks.push(['[2] read_knowledge：越界路径必须被拒（不许读到包外）', async () => {
  const bad = await readKnowledgeTool.run({ path: '../../etc/passwd' }, { pack });
  assert(typeof bad === 'string' && /只能读取|超出|非法|不存在|路径/.test(bad), `越界路径没有被拒：${String(bad).slice(0, 60)}`);
  const okRes = await readKnowledgeTool.run({ path: 'references/visual-aesthetics.md', limit: 5 }, { pack });
  assert(/^1	/.test(String(okRes)) && /VAE-1/.test(String(okRes)), `正常读库失败：${String(okRes).slice(0, 60)}`);
  return '越界被拒 · 正常可读';
}]);

/* ───────────────── [3] 注入预算 ───────────────── */

check('[3] 注入预算：最坏一轮（一级岗位 + 预读）总字符量受控', () => {
  const worst = [
    '让导演先出个方案，这场戏什么调性，帮我做美学拆解，顺便看下走位和 BGM 怎么铺',
    '分镜导演帮我拆分镜，场景一致性怎么保证，配乐表怎么排，工具链接入哪个',
  ];
  const rows = worst.map((text) => {
    const pre = prefetchKnowledge(pack, text);
    const route = routeRole(pack, text, Boolean(pre));
    return { text, pre: pre.length, block: route.block.length, level: route.level, total: pre.length + route.block.length };
  });
  const max = rows.reduce((a, b) => (a.total > b.total ? a : b));
  // 硬上限：预读 9000 + 岗位注入 1200 + 说明行，留 1000 余量
  assert(max.total <= 11200, `最坏一轮注入 ${max.total} 字，超过 11200 预算`);
  assert(max.pre <= 9300, `预读 ${max.pre} 字，超过 9000 + 提示行上限`);
  return `最坏 ${max.total} 字（预读 ${max.pre} + 岗位 ${max.block}，level=${max.level}）`;
});

check('[3] 截断可恢复：预读被截断时给出 read_knowledge 续读指令', () => {
  const out = prefetchKnowledge(pack, '这场戏什么调性');
  const lines = out.split('\n').length;
  assert(lines <= 120, `预读输出 ${lines} 行，超出 50 行 × 2 行的上限`);
  assert(/read_knowledge/.test(out), '截断提示缺失');
  return `${lines} 行 · 含续读指令`;
});

/* ───────────────── [4] 并发缓存 ───────────────── */

check('[4] 并发缓存：多会话交错不串会话，命中率正常', () => {
  // 容量必须 ≥ 会话数，否则第二轮必然已被淘汰（第一版测试就是这样自己判红的）
  const cache = new InjectCache(32);
  const sessions = Array.from({ length: 20 }, (_, i) => `s${i}`);
  for (let round = 0; round < 3; round += 1) {
    for (const s of sessions) {
      const text = `会话${s}的话`;
      const val = cache.route(s, 'v3.138.0', text, () => `out:${s}`);
      assert(val === `out:${s}`, `会话 ${s} 拿到了别人的结果：${val}`);
    }
  }
  const stat = cache.stats();
  assert(stat.hits === 40, `交错三轮应命中 40 次，实际 ${stat.hits}`);
  return `hits=${stat.hits} misses=${stat.misses} entries=${stat.entries}`;
});

check('[4] 容量上限：超出 maxEntries 时按 LRU 淘汰，且不误删别的会话', () => {
  const cache = new InjectCache(8);
  for (let i = 0; i < 20; i += 1) cache.route(`s${i}`, 'v3.138.0', `话${i}`, () => i);
  const stat = cache.stats();
  assert(stat.entries <= 8, `容量 8 却存了 ${stat.size} 条，淘汰失效`);
  // 最近插入的 8 条应仍在：再问一次应命中
  const again = cache.route('s19', 'v3.138.0', '话19', () => -1);
  assert(again === 19, `最新一条被误删：拿到 ${again}`);
  return `entries=${stat.entries} · 最新一条仍在缓存（${again}）`;
});

check('[4] 缓存键含包版本：换版本后旧结果不复活', () => {
  const cache = new InjectCache(8);
  const a = cache.route('s1', 'v3.138.0', '这场戏什么调性', () => 'old');
  const b = cache.route('s1', 'v3.139.0', '这场戏什么调性', () => 'new');
  assert(a === 'old' && b === 'new', `换版本后仍复用旧值：${a}/${b}`);
  return 'v3.138.0→old · v3.139.0→new';
});

/* ───────────────── [5] 降级 ───────────────── */

check('[5] 降级：空目录 / 缺 references / 半同步 —— 只许少给，不许抛错', () => {
  const notes = [];
  // (a) 空目录：loadPack 必须返回 null 而不是抛错
  const empty = tmp('empty');
  assert(loadPack(empty) === null, '空目录没有返回 null');
  notes.push('空目录→null');
  // (b) 只有 plugin.json，没有 references：解析出空数组，路由落第 5 级
  const bare = tmp('bare');
  fs.mkdirSync(path.join(bare, '.codebuddy-plugin'), { recursive: true });
  fs.copyFileSync(
    path.join(realPackRoot, '.codebuddy-plugin', 'plugin.json'),
    path.join(bare, '.codebuddy-plugin', 'plugin.json'),
  );
  const bareP = loadPack(bare);
  assert(bareP && bareP.instincts.length === 0, '缺 references 时应解析出空本能而不是抛错');
  assert(routeRole(bareP, '这场戏什么调性').level >= 4, '缺本能时不该判出岗位');
  assert(prefetchKnowledge(bareP, '这场戏什么调性') === '', '缺路由表时应零注入');
  notes.push('缺 references→0 本能/零注入');
  // (c) 半同步：路由表在，但目标文件被删掉 → 该条不注入，其它仍正常
  const half = tmp('half');
  fs.cpSync(path.join(realPackRoot, 'references'), path.join(half, 'references'), { recursive: true });
  fs.mkdirSync(path.join(half, '.codebuddy-plugin'), { recursive: true });
  fs.copyFileSync(
    path.join(realPackRoot, '.codebuddy-plugin', 'plugin.json'),
    path.join(half, '.codebuddy-plugin', 'plugin.json'),
  );
  fs.rmSync(path.join(half, 'references', 'visual-aesthetics.md'));
  const halfP = loadPack(half);
  const out = prefetchKnowledge(halfP, '这场戏什么调性');
  assert(!out.includes('visual-aesthetics.md'), '目标文件已删却仍注入了它（会读到空/抛错）');
  assert(prefetchKnowledge(halfP, '帮我拆分镜').length > 0, '一个文件缺失把其它预读也拖死了');
  notes.push('半同步→跳过缺失、其余照常');
  for (const d of [empty, bare, half]) fs.rmSync(d, { recursive: true, force: true });
  return notes.join(' · ');
});

check('[5] 降级：本能矩阵列数错的行被跳过，不造出字段错位的假岗位', () => {
  const bad = tmp('badcol');
  fs.mkdirSync(path.join(bad, '.codebuddy-plugin'), { recursive: true });
  fs.mkdirSync(path.join(bad, 'references'), { recursive: true });
  fs.copyFileSync(
    path.join(realPackRoot, '.codebuddy-plugin', 'plugin.json'),
    path.join(bad, '.codebuddy-plugin', 'plugin.json'),
  );
  const src = fs.readFileSync(path.join(realPackRoot, 'references', 'instinct-matrix.md'), 'utf8').split('\n');
  // 把第一行数据行砍掉一列（模拟有人手动编辑时删了竖线）
  const idx = src.findIndex((l) => /^\|\s*`[a-z0-9-]+`/.test(l));
  const broken = src.slice();
  broken[idx] = broken[idx].replace('|', ''); // 少一个分隔符 → 7 列
  fs.writeFileSync(path.join(bad, 'references', 'instinct-matrix.md'), broken.join('\n'));
  const p = loadPack(bad);
  assert(p.instincts.length === pack.instincts.length - 1, `列数错的行没被跳过：解析出 ${p.instincts.length} 条（应为 ${pack.instincts.length - 1}）`);
  assert(p.instincts.every((i) => i.trigger && i.first && i.priority), '跳过失败，仍造出了字段错位的行');
  fs.rmSync(bad, { recursive: true, force: true });
  return `坏行被跳过 · 剩 ${p.instincts.length} 条且字段完整`;
});

/* ───────────────── [7] 规模 ───────────────── */

function synthPack(roles) {
  const dir = tmp(`scale${roles}`);
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  const meta = JSON.parse(fs.readFileSync(path.join(realPackRoot, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
  const members = [];
  const instinctLines = [];
  const indexLines = [];
  for (let i = 0; i < roles; i += 1) {
    const id = `r${String(i).padStart(4, '0')}`;
    members.push({ id, name: { zh: `岗${i}` }, profession: { zh: `职务${i}` } });
    instinctLines.push(
      `| \`${id}\` · 岗${i} | 触发词${i}、词语${i} | 产物${i} | P2 | 规范${i} | 边界${i} | 拒绝${i} | 交接 → 下游${i} |`,
    );
    indexLines.push(`| \`${id}\` | 岗${i} | E4 | \`knowledge-index.md\`：本岗那一栏 | — | PC1 | — |`);
  }
  meta.members = members;
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify(meta, null, 2));
  fs.writeFileSync(
    path.join(dir, 'references', 'instinct-matrix.md'),
    ['# 合成本能矩阵', '| 岗位 | 触发 | 首产物 | 优先级 | 输出规范 | 边界 | 拒绝条件 | 交接 |', '|---|---|---|---|---|---|---|---|', ...instinctLines].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'references', 'instinct-index.md'),
    ['| 岗位 | 名 | 入口 | 主库 | 判据 | 前置 | 脚本 |', '|---|---|---|---|---|---|---|', ...indexLines].join('\n'),
  );
  for (const f of ['knowledge-router.md', 'entry-points.md', 'entry-precheck.md', 'engine-capability-index.md']) {
    fs.copyFileSync(path.join(realPackRoot, 'references', f), path.join(dir, 'references', f));
  }
  return dir;
}

check('[7] 规模：46 → 200 → 500 → 1000 岗，加载与路由耗时是否线性', () => {
  const sizes = [46, 200, 500, 1000];
  const rows = [];
  for (const n of sizes) {
    const dir = n === 46 ? realPackRoot : synthPack(n);
    const t0 = process.hrtime.bigint();
    const p = loadPack(dir);
    const load = ms(t0);
    assert(p && p.instincts.length === n, `${n} 岗合成包解析出 ${p?.instincts.length} 条`);
    const texts = ['这场戏什么调性', '帮我拆分镜', 'BGM 怎么铺', '场景不连续'];
    const t1 = process.hrtime.bigint();
    for (let i = 0; i < 200; i += 1) routeRole(p, texts[i % texts.length]);
    const routeCost = ms(t1) / 200;
    const t2 = process.hrtime.bigint();
    for (let i = 0; i < 100; i += 1) prefetchKnowledge(p, texts[i % texts.length]);
    const preCost = ms(t2) / 100;
    rows.push({ n, load, routeCost, preCost });
    if (n !== 46) fs.rmSync(dir, { recursive: true, force: true });
  }
  const base = rows[0];
  const biggest = rows[rows.length - 1];
  // 1000 岗是 46 岗的 21.7 倍，耗时不设严格线性（正则/循环本身就线性），只卡绝对预算
  assert(biggest.routeCost < 5, `1000 岗单次路由 ${biggest.routeCost.toFixed(3)}ms ≥ 5ms`);
  assert(biggest.load < 500, `1000 岗加载 ${biggest.load.toFixed(0)}ms ≥ 500ms`);
  return rows
    .map((r) => `${r.n}岗 加载${r.load.toFixed(1)}ms 路由${r.routeCost.toFixed(3)}ms 预读${r.preCost.toFixed(3)}ms`)
    .join(' · ') + `｜路由增长 ${(biggest.routeCost / base.routeCost).toFixed(1)}×（岗数增长 ${(biggest.n / base.n).toFixed(1)}×）`;
});

/* ───────────────── 收尾 ───────────────── */

(async () => {
  for (const [name, fn] of asyncChecks) {
    try {
      results.push({ ok: true, name, detail: (await fn()) || '' });
    } catch (error) {
      results.push({ ok: false, name, detail: error.message });
    }
  }
  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
  process.exit(failed.length ? 1 : 0);
})();
