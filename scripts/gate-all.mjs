/**
 * 门禁汇总（gate:all）
 *
 * 存在的原因：全仓 85+ 个 verify:* 门禁，实际执行时只能一条条挑着跑，
 * "我挑着跑了几条"和"全绿"看起来一样——这轮已经因此漏过一次（门禁条目被截掉仍报全绿）。
 *
 * 设计：
 *   · 快门禁（FAST）：纯 Node/本地二进制、不启动应用、不联网，几十秒内能跑完的，
 *     默认全跑；任何一条 FAIL 或超时都让整体退出码为 1。
 *   · 慢门禁：需要启动 Electron、真实素材、外部模型的，单独列出，按需用
 *     `npm run verify:<名字>` 或 `node scripts/gate-all.mjs --all` 执行。
 *   · 每条都打印耗时，便于发现"其实很慢"的误分类，随时调整下面的两份名单。
 *
 * 用法：
 *   npm run gate:all                 跑快门禁子集
 *   npm run gate:all -- --all        连慢门禁一起跑（很慢）
 *   npm run gate:all -- --only vad,thumb   只跑指定几条
 *   npm run gate:all -- --timeout 300      单条超时秒数（默认 180）
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 快门禁：不启动应用、不联网、无需真实素材 */
const FAST = [
  'verify:vad',
  'verify:stability',
  'verify:thumb',
  'verify:asr',
  'verify:otio',
  'verify:tool-surface',
  'verify:api-profiles',
  'verify:recipes',
  'verify:share',
  'verify:guard',
  'verify:errors',
  'verify:tokens',
  'verify:task-progress',
  'verify:export-queue',
  'verify:history-stack',
  'verify:inject-cache',
  'verify:lazy-thumbs',
  'verify:preset-thumbs',
  'verify:session-share',
  'verify:alignment',
  'verify:memory',
  'verify:edge-diff',
  'verify:video-region',
  'verify:music',
];

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const valueOf = (name, fallback) => {
  const at = argv.indexOf(`--${name}`);
  return at >= 0 && argv[at + 1] ? argv[at + 1] : fallback;
};

const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
const all = Object.keys(pkg.scripts).filter((name) => name.startsWith('verify:'));
const timeoutSec = Number(valueOf('timeout', '180')) || 180;
const only = valueOf('only', '');
const targets = only
  ? only.split(',').map((item) => (item.startsWith('verify:') ? item : `verify:${item.trim()}`))
  : flag('all')
    ? all
    : FAST;

const missing = targets.filter((name) => !pkg.scripts[name]);
if (missing.length) {
  console.log(`有脚本不存在：${missing.join(', ')}`);
  process.exit(1);
}

function run(name) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('npm', ['run', name], { shell: true, windowsHide: true });
    let out = '';
    const keep = (chunk) => {
      out += chunk.toString('utf8');
      if (out.length > 20000) out = out.slice(-10000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      resolve({ name, status: 'timeout', ms: Date.now() - started, out });
    }, timeoutSec * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ name, status: code === 0 ? 'pass' : 'fail', ms: Date.now() - started, out, code });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ name, status: 'fail', ms: Date.now() - started, out: err.message });
    });
  });
}

/** 从输出里取出门禁自己的汇总行与失败/跳过项，便于一眼看到问题 */
function digest(out) {
  const lines = out.split(/\r?\n/);
  const summary = [...lines].reverse().find((line) => /\d+\/\d+ 通过/.test(line)) || '';
  const skipped = lines.filter((line) => /^SKIP\b/.test(line.trim())).map((line) => line.trim());
  const failed = lines.filter((line) => /^FAIL\b/.test(line.trim())).map((line) => line.trim());
  return { summary: summary.trim(), skipped, failed };
}

console.log(`门禁汇总：${targets.length} 条，单条超时 ${timeoutSec}s${only ? '（--only）' : flag('all') ? '（--all）' : '（快门禁子集）'}\n`);

const results = [];
for (const name of targets) {
  process.stdout.write(`${name} … `);
  const result = await run(name);
  const { summary, skipped, failed } = digest(result.out);
  results.push({ ...result, summary, skipped, failed });
  const mark = result.status === 'pass' ? 'PASS' : result.status === 'timeout' ? 'TIMEOUT' : 'FAIL';
  console.log(`${mark}  ${(result.ms / 1000).toFixed(1)}s  ${summary}`);
  for (const line of failed) console.log(`    ${line}`);
  for (const line of skipped) console.log(`    ${line}`);
}

const pass = results.filter((item) => item.status === 'pass');
const fail = results.filter((item) => item.status === 'fail');
const timeout = results.filter((item) => item.status === 'timeout');
const skippedTotal = results.reduce((sum, item) => sum + item.skipped.length, 0);

console.log('');
console.log(`合计：PASS ${pass.length} / FAIL ${fail.length} / TIMEOUT ${timeout.length} / 跳过的用例 ${skippedTotal} 条`);
if (fail.length) console.log(`失败：${fail.map((item) => item.name).join(', ')}`);
if (timeout.length) console.log(`超时：${timeout.map((item) => item.name).join(', ')}（可用 --timeout 放宽，或挪进慢门禁名单）`);

if (!only && !flag('all')) {
  const rest = all.filter((name) => !FAST.includes(name));
  console.log('');
  console.log(`未纳入快门禁的 ${rest.length} 条（需启动应用/真实素材/外部服务，按需运行）：`);
  console.log(`  ${rest.join('  ')}`);
}

// 失败/超时的原始输出留一份，避免"只看到一行 FAIL"没法查
if (fail.length || timeout.length) {
  const log = path.join(process.cwd(), 'gate-all-failures.log');
  const body = [...fail, ...timeout].map((item) => `===== ${item.name} (${item.status}) =====\n${item.out}`).join('\n\n');
  fs.writeFileSync(log, body, 'utf8');
  console.log(`\n失败详情已写入 ${path.relative(process.cwd(), log)}`);
  process.exitCode = 1;
}
