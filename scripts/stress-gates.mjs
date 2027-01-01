/**
 * 门禁反向验证（变异测试 · KD-H 第二轮 · 2027-01-01）
 *
 * 问题：`check_director_intake` G1–G8、引擎 `verify:pack` 现在**全绿**。
 * 但"全绿"只能证明现在没坏，**证明不了坏了会红**——如果某条断言其实恒真，
 * 它就是个摆设，而且永远不会有人发现。
 *
 * 做法：把专家包复制到系统临时目录，做 6 个**应当被抓到**的破坏，
 * 每破坏一次就跑一次真门禁（不是重写一份判据），确认它会红；跑完还原。
 *
 * | 变异 | 期望抓它的门禁 |
 * |---|---|
 * | M1 路由表删掉一个库 | G8 |
 * | M2 路由表塞一个不存在的文件 | G8 |
 * | M3 触发卡删掉一个库 | G6-2 / G7 |
 * | M4 岗位卡删掉必读库 | G7 |
 * | M5 本能矩阵删掉库 | G7 |
 * | M6 本能矩阵某行砍掉一列 | 引擎 verify:pack（条数与角色数一致） |
 *
 * 跑法：npx tsx scripts/stress-gates.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const srcPack = path.resolve(repoRoot, '..', 'quanzhenpai-studio');

if (!fs.existsSync(path.join(srcPack, 'references', 'knowledge-router.md'))) {
  console.log(`FAIL  找不到源专家包：${srcPack}（可用 AGENT_PACK 指定）`);
  process.exit(1);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'qzp-mutate-'));
// G3 会读 samples/director-intake-matrix.md，所以 samples 也要带（只带 md，省时间）
for (const part of ['.codebuddy-plugin', 'references', 'agents', 'scripts', 'checklists', 'samples']) {
  const from = path.join(srcPack, part);
  if (!fs.existsSync(from)) continue;
  fs.cpSync(from, path.join(work, part), {
    recursive: true,
    filter: (src) => part !== 'samples' || fs.statSync(src).isDirectory() || src.endsWith('.md'),
  });
}
fs.copyFileSync(path.join(srcPack, 'rules-manifest.json'), path.join(work, 'rules-manifest.json'));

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

/** 跑 A 包门禁（在临时副本上），返回 {code, out} */
function runPackGate() {
  try {
    const out = execFileSync('python', ['scripts/check_director_intake.py'], {
      cwd: work,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

/** 跑引擎门禁（AGENT_PACK 指向临时副本），返回 {code, out} */
function runEngineGate() {
  try {
    const out = execFileSync('npx', ['tsx', 'scripts/verify-pack-instinct.mjs'], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, AGENT_PACK: work },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status ?? 1, out: `${error.stdout ?? ''}${error.stderr ?? ''}` };
  }
}

const rel = (p) => path.join(work, p);

/** 改动 → 跑门禁 → 还原；断言门禁变红且报错文本里出现预期关键字 */
function mutate({ tag, file, apply, expect, gate = 'pack' }) {
  const target = rel(file);
  const original = fs.readFileSync(target, 'utf8');
  try {
    const changed = apply(original);
    assert(changed !== original, `${tag}：改动没生效（要替换的文本不存在？）`);
    fs.writeFileSync(target, changed);
    const res = gate === 'pack' ? runPackGate() : runEngineGate();
    assert(res.code !== 0, `${tag}：门禁仍然通过（该断言可能恒真）`);
    assert(
      new RegExp(expect, 'i').test(res.out),
      `${tag}：门禁红了但报错不是预期项（期望匹配 /${expect}/）：${res.out.trim().split('\n').slice(-3).join(' | ')}`,
    );
    const hit = (res.out.match(new RegExp(`.*(${expect}).*`, 'i'))?.[0] ?? '').trim().slice(0, 90);
    return hit || `exit=${res.code}`;
  } finally {
    fs.writeFileSync(target, original);
  }
}

/* 对照组：未变异的副本必须通过，否则后面所有"变红"都不算证据 */
check('对照组：未变异的副本，A 包门禁与引擎门禁都必须通过', () => {
  const a = runPackGate();
  assert(a.code === 0, `未变异副本就已不通过：${a.out.trim().split('\n').slice(-2).join(' | ')}`);
  const b = runEngineGate();
  assert(b.code === 0, `引擎门禁在未变异副本上不通过：${b.out.trim().split('\n').slice(-2).join(' | ')}`);
  return '两门禁在副本上均 PASS（基准成立）';
});

check('M1 路由表删掉 visual-aesthetics → G8 必须红', () =>
  mutate({
    tag: 'M1',
    file: 'references/knowledge-router.md',
    apply: (t) => t.split('\n').filter((l) => !l.includes('visual-aesthetics.md')).join('\n'),
    expect: '未进知识路由表',
  }));

check('M2 路由表塞一个不存在的文件 → G8 必须报死引用', () =>
  mutate({
    tag: 'M2',
    file: 'references/knowledge-router.md',
    apply: (t) => `${t}\n| 测试死引用 | \`no-such-library.md\` |\n`,
    expect: '文件不存在',
  }));

check('M3 触发卡删掉 visual-aesthetics → G6-2 必须红', () =>
  mutate({
    tag: 'M3',
    file: 'references/trigger-cards.md',
    apply: (t) => t.replace(/visual-aesthetics(\.md)?/g, 'zzz-placeholder$1'),
    expect: '新库缺触发入口',
  }));

check('M4 岗位卡全部删掉必读库 → G7 必须红（缺岗位必读）', () => {
  /* 单删一张卡**测不出来**：G7 只要求"任意一张卡里有"，G9 只要求 ≥2 张。
     这本身是变异测试的收获——所以这一条改成"全部删掉"，那才是真断链。 */
  const dir = path.join(work, 'agents');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  const backup = new Map(files.map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  try {
    let touched = 0;
    for (const f of files) {
      const src = backup.get(f);
      if (!src.includes('visual-aesthetics')) continue;
      fs.writeFileSync(path.join(dir, f), src.replace(/visual-aesthetics(\.md)?/g, 'zzz-placeholder$1'));
      touched += 1;
    }
    assert(touched > 0, '没有一张岗位卡写了 visual-aesthetics，变异无从下手');
    const res = runPackGate();
    assert(res.code !== 0, 'M4：门禁仍然通过（该断言可能恒真）');
    assert(/三入口不全|岗位必读/.test(res.out), `M4：红了但不是预期项：${res.out.trim().replace(/\n/g, ' | ').slice(-200)}`);
    const hit = (res.out.match(/.*(三入口不全|岗位必读).*/)?.[0] ?? '').trim().slice(0, 90);
    return `动了 ${touched} 张卡 · ${hit}`;
  } finally {
    for (const [f, src] of backup) fs.writeFileSync(path.join(dir, f), src);
  }
});

check('M5 本能矩阵删掉 visual-aesthetics → G7 必须红', () =>
  mutate({
    tag: 'M5',
    file: 'references/instinct-matrix.md',
    apply: (t) => t.replace(/visual-aesthetics(\.md)?/g, 'zzz-placeholder$1'),
    expect: '三入口不全',
  }));

check('M6 本能矩阵砍掉一行的一列 → 引擎 verify:pack 必须红（条数与角色数不一致）', () =>
  mutate({
    tag: 'M6',
    file: 'references/instinct-matrix.md',
    apply: (t) => {
      const lines = t.split('\n');
      const idx = lines.findIndex((l) => /^\|\s*`[a-z0-9-]+`/.test(l));
      lines[idx] = lines[idx].replace('|', ''); // 少一个分隔符 → 7 列，loader 会整行丢弃
      return lines.join('\n');
    },
    expect: '条数与角色数|46',
    gate: 'engine',
  }));

fs.rmSync(work, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  — ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed.length}/${results.length} 通过${failed.length ? `，失败：${failed.map((r) => r.name).join('、')}` : ''}`);
process.exit(failed.length ? 1 : 0);
