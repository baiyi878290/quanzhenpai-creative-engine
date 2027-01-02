/**
 * 原生本能链路门禁（KD-G 收尾 · 2027-01-01）
 *
 * 回答一个问题：**包里的新库，在引擎里是不是"本能"？**
 * 「本能」在本仓的可证形态只有一条链路：
 *
 *   源包 references/*.md
 *     → pack/ 镜像（引擎实际加载的那份）
 *     → loadPack 解析（IM-1 46 行 / EP-1 6 入口 / II-1 46 行）
 *     → 每轮 prefetchKnowledge（按 knowledge-router.md 命中，无需工具调用、无需用户说触发词）
 *     → 拼进本轮 task
 *
 * 链上任何一环断了，用户都得自己说"去看某某库"，那就不是本能。所以这里逐环断言：
 *
 *   1) 镜像一致：源包与 pack/ 的文件集合与内容哈希必须相同（本地更新必须真进引擎）
 *   2) 解析无损：46 岗本能全解析出来，且新库名能在**解析后的字段**里读到（不是只在 md 里）
 *   3) 路由可达：knowledge-router.md 里每个新库都有行，且引用的文件都存在（无死引用）
 *   4) 预读真取到：给自然话，prefetchKnowledge 的输出里必须出现该库文件（这是"零指令"的证据）
 *   5) 零额外开销：单轮预读耗时在阈值内（热缓存），否则"本能"会变成"卡顿"
 *   6) 本能层不脱节：美学问法仍判到对应岗位，且注入块里带得出新库线索
 *
 * 跑法：npm run verify:native
 * 可用 AGENT_PACK 指定源包目录，缺省取与本仓库同级的 quanzhenpai-studio。
 * 注意：本脚本只读，不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadPack } from '../src/pack/loader.ts';
import { isSkip, skip } from './lib/gate.mjs';
import { prefetchKnowledge } from '../src/desktop/assistant/prefetch.ts';
import { routeRole } from '../src/desktop/assistant/route.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const packRoot = path.join(repoRoot, 'pack');
const sourceRoot = process.env.AGENT_PACK || path.resolve(repoRoot, '..', 'quanzhenpai-studio');

/** 本轮（KD-D / KD-F / KD-G）新增、必须"原生可达"的库 */
const NATIVE_LIBS = [
  'ai-editing-agent',
  'director-toolchain',
  'bgm-cue-sheet',
  'scene-consistency',
  'staging-solver',
  'visual-aesthetics',
];

/** 每库两句"用户会这么说"的话：不出现库名本身，用来证明命中靠的是路由表而不是关键词自证 */
const PROBES = {
  'ai-editing-agent': ['口播素材怎么删才不会留着半句', '字幕烧制放在哪一步'],
  'director-toolchain': ['这块接入哪个平台能力', '模型接口怎么挑一条能用的'],
  'bgm-cue-sheet': ['主题旋律要几条', '给我出一张配乐表'],
  'scene-consistency': ['这两个场景不连续', '下一场还是同一个场景吗'],
  'staging-solver': ['帮我看下走位', '过肩镜头怎么摆'],
  'visual-aesthetics': ['这场戏什么调性', '画面有没有味道'],
};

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

const pack = loadPack(packRoot);
if (!pack) {
  console.log(`FAIL  引擎内置专家包不可加载  — ${packRoot}`);
  process.exit(1);
}

/** 递归列出目录下的文件（相对路径 → sha1），用于镜像比对 */
function digestDir(root) {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      // 与 sync_pack_mirror.py 的契约对齐：`_` 开头的是**脚本生成的产物**（如
      // _capability_audit_raw.json），同步器明确跳过，镜像比对也必须跳过——
      // 否则每跑一次 audit 就会把这条断言判红，而"红"是假警报。
      if (entry.name === '__pycache__' || entry.name.endsWith('.pyc')) continue;
      if (entry.name.startsWith('_')) continue;
      if (!['.md', '.py', '.json'].includes(path.extname(entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const rel = path.relative(root, full).split(path.sep).join('/');
      out.set(rel, createHash('sha1').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------- 1 镜像一致

check('镜像一致：源包与 pack/ 的文件集合与内容哈希相同', () => {
  if (!fs.existsSync(sourceRoot)) {
    return skip(`未找到源包 ${sourceRoot}`);
  }
  const subdirs = ['references', 'agents', 'checklists', 'scripts'];
  const diffs = [];
  let total = 0;
  for (const sub of subdirs) {
    const a = path.join(sourceRoot, sub);
    const b = path.join(packRoot, sub);
    assert(fs.existsSync(a) && fs.existsSync(b), `${sub}/ 目录缺失（源包或镜像）`);
    const left = digestDir(a);
    const right = digestDir(b);
    total += right.size;
    for (const [rel, hash] of right) {
      if (!left.has(rel)) diffs.push(`${sub}/${rel} 只在镜像里`);
      else if (left.get(rel) !== hash) diffs.push(`${sub}/${rel} 内容不同`);
    }
    for (const rel of left.keys()) {
      if (!right.has(rel)) diffs.push(`${sub}/${rel} 未同步到镜像`);
    }
  }
  assert(
    !diffs.length,
    `镜像与源包不一致 ${diffs.length} 处（先跑源包的 scripts/sync_pack_mirror.py --apply）：`
    + ` ${diffs.slice(0, 5).join('；')}`,
  );
  return `${total} 个文件全一致`;
});

// ---------------------------------------------------------------- 2 解析无损

check('解析无损：46 岗本能全解析，且新库名进了"解析后的字段"而非只在 md 里', () => {
  assert(pack.instincts.length === pack.roles.length,
    `本能 ${pack.instincts.length} 条 ≠ 岗位 ${pack.roles.length} 个（有行被静默丢弃，多半是列数不是 8）`);
  const ids = new Set(pack.instincts.map((i) => i.id));
  assert(ids.size === pack.instincts.length, '本能矩阵出现重复岗位 id');
  const blob = pack.instincts
    .map((i) => [i.trigger, i.first, i.norm, i.boundary, i.refuse, i.handoff].join(' '))
    .join('\n');
  const missing = NATIVE_LIBS.filter((lib) => !blob.includes(lib));
  assert(!missing.length, `以下新库没有出现在任何岗位的本能字段里：${missing.join('、')}`);
  const rows = pack.instinctIndex ?? [];
  assert(rows.length === pack.roles.length,
    `II-1 解析出 ${rows.length} 行 ≠ 46 岗（列数可能被改过）`);
  return `${pack.instincts.length} 条本能 / ${rows.length} 行 II-1 / ${pack.entryPoints.length} 个入口`;
});

// ---------------------------------------------------------------- 3 路由可达 + 无死引用

check('路由可达：新库在 knowledge-router.md 有行，且引用的文件都真实存在', () => {
  const file = path.join(packRoot, 'references', 'knowledge-router.md');
  const text = fs.readFileSync(file, 'utf8');
  const missing = NATIVE_LIBS.filter((lib) => !text.includes(lib));
  assert(!missing.length, `路由表里查不到以下库（引擎永不预读它们）：${missing.join('、')}`);
  const referenced = [...text.matchAll(/`([^`]+\.md)`/g)].map((m) => m[1]);
  const dead = [...new Set(referenced)].filter(
    (name) => !fs.existsSync(path.join(packRoot, 'references', name)),
  );
  assert(!dead.length, `路由表死引用（文件不存在）：${dead.join('、')}`);
  return `${NATIVE_LIBS.length} 库已进表 · 引用 ${new Set(referenced).size} 份 · 死引用 0`;
});

// ---------------------------------------------------------------- 4 预读真取到（零指令证据）

check('零指令命中：自然话经 prefetchKnowledge 直接取到对应库（无需工具调用、无需说库名）', () => {
  const misses = [];
  let total = 0;
  for (const lib of NATIVE_LIBS) {
    for (const sentence of PROBES[lib]) {
      total += 1;
      const out = prefetchKnowledge(pack, sentence);
      if (!out.includes(`references/${lib}.md`)) {
        misses.push(`「${sentence}」未取到 ${lib}.md（${out ? '取到的是其它库' : '零注入'}）`);
      }
    }
  }
  assert(!misses.length, `${misses.length}/${total} 句未命中：${misses.slice(0, 4).join('；')}`);
  return `${total}/${total} 句命中（6 库 × 2 句）`;
});

check('注入形态：预读片段自带来源说明，可整段拼进 task', () => {
  const out = prefetchKnowledge(pack, '这场戏什么调性');
  assert(out.startsWith('[知识库预读]'), `预读片段开头不是 [知识库预读]：${out.slice(0, 40)}`);
  assert(out.includes('read_knowledge'), '截断提示缺失（模型不知道还能用 read_knowledge 深读）');
  return `${out.length} 字 · 含 read_knowledge 兜底提示`;
});

// ---------------------------------------------------------------- 5 耗时

check('零额外开销：热缓存下单轮预读耗时不拖慢响应', () => {
  const sentence = '这场戏什么调性，帮我定一下';
  for (let i = 0; i < 5; i += 1) prefetchKnowledge(pack, sentence); // 预热
  const samples = [];
  for (let i = 0; i < 40; i += 1) {
    const t0 = process.hrtime.bigint();
    prefetchKnowledge(pack, sentence);
    samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  samples.sort((a, b) => a - b);
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  const p95 = samples[Math.floor(samples.length * 0.95) - 1];
  assert(avg < 20, `平均 ${avg.toFixed(2)}ms ≥ 20ms 阈值`);
  assert(p95 < 50, `p95 ${p95.toFixed(2)}ms ≥ 50ms 阈值`);
  return `平均 ${avg.toFixed(2)}ms · p95 ${p95.toFixed(2)}ms（40 次热跑）`;
});

// ---------------------------------------------------------------- 6 本能层不脱节

check('本能层不脱节：美学/调度问法仍判到岗位，且注入块带得出库线索', () => {
  const cases = [
    ['这场戏什么调性，帮我定一下', 'director'],
    ['三个人站位怎么排', 'storyboard-director'],
    ['色彩氛围我想要更冷一点', 'art-director'],
  ];
  const bad = [];
  for (const [sentence, want] of cases) {
    const route = routeRole(pack, sentence);
    if (route.level !== 2) bad.push(`「${sentence}」level=${route.level}（期望 2）`);
    else if (route.roleId !== want) bad.push(`「${sentence}」→ ${route.roleId}（期望 ${want}）`);
  }
  assert(!bad.length, bad.join('；'));
  const block = routeRole(pack, '这场戏什么调性，帮我定一下').block;
  assert(block.includes('美学'), '导演岗注入块里读不到「美学」触发线索（本能层脱节）');
  return '3 句全部 level=2 且岗位正确 · 注入块含美学线索';
});

// ---------------------------------------------------------------- 收尾

const failed = results.filter((r) => !r.ok);
const skippedCount = results.filter((r) => r.skipped).length;
for (const r of results) {
  const tag = r.ok ? (r.skipped ? 'SKIP' : 'PASS') : 'FAIL';
  console.log(`${tag}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(
  `\n${results.length - failed.length - skippedCount}/${results.length - skippedCount} 通过`
  + (skippedCount ? `，跳过 ${skippedCount}` : '')
  + (failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''),
);
process.exit(failed.length ? 1 : 0);
