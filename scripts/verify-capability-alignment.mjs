/**
 * 能力对齐总验收（M4）：逐条核对 .trae/spec/canvas-reference/features.json 的 72 条。
 *
 * 判定规则（务实版：既防虚报，也不因简单位置条目误报）：
 *  硬性失败：
 *    - 状态不在 一致 / 部分 / 需云端或模型
 *    - evidence 完全为空
 *    - evidence 里的「文件:行号」无法在仓库中定位到真实文件
 *  软性告警：
 *    - 行号超出当前文件行数（文件演进后漂移，需回写）
 *    - note 少于 20 字（UI 原子项可以短，但要汇总可见）
 *
 * 用法：node scripts/verify-capability-alignment.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SPEC = path.join(ROOT, '.trae', 'spec', 'canvas-reference', 'features.json');
const ALLOWED = new Set(['一致', '部分', '需云端或模型']);
const SCAN_ROOTS = ['src', 'scripts', '.trae'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist-desktop', 'release']);

/** 建立 文件名 → 绝对路径 索引，用来解析 evidence 里省略目录的写法（如 canvas.js:128） */
const indexPath = (() => {
  const map = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.tmp-') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const list = map.get(entry.name) || [];
        list.push(full);
        map.set(entry.name, list);
      }
    }
  };
  for (const root of SCAN_ROOTS) {
    const dir = path.join(ROOT, root);
    if (fs.existsSync(dir)) walk(dir);
  }
  return map;
})();

const linesOf = (absolute) => fs.readFileSync(absolute, 'utf8').split('\n').length;

function resolve(fileRef) {
  if (fileRef.includes('/')) {
    const direct = path.join(ROOT, fileRef);
    if (fs.existsSync(direct)) return direct;
  }
  const hits = indexPath.get(path.basename(fileRef)) || [];
  return hits.length === 1 ? hits[0] : hits[0] || null;
}

const features = JSON.parse(fs.readFileSync(SPEC, 'utf8').replace(/^\uFEFF/, ''));
const failures = [];
const driftWarnings = [];
const shortNotes = [];
const counts = new Map();

for (const item of features) {
  const label = String(item.name || item.id);
  if (!ALLOWED.has(item.status)) failures.push(`${label}：状态非法「${item.status}」`);
  counts.set(item.status, (counts.get(item.status) || 0) + 1);

  const node_ = String(item.note || '').trim();
  if (node_.length < 20) shortNotes.push(`${label}（${node_.length} 字）`);

  const evidence = String(item.evidence || '').trim();
  if (!evidence) {
    failures.push(`${label}：evidence 为空`);
    continue;
  }
  const refs = [...evidence.matchAll(/([\w./-]+\.(?:js|ts|mjs|html|json|py|css)):(\d+)/g)];
  if (!refs.length) {
    failures.push(`${label}：evidence 里没有「文件:行号」`);
    continue;
  }
  let resolvedAny = false;
  for (const [, fileRef, lineText] of refs) {
    const abs = resolve(fileRef);
    if (!abs) continue;
    resolvedAny = true;
    const lines = linesOf(abs);
    if (Number(lineText) > lines) driftWarnings.push(`${label}：${fileRef}:${lineText} 超出 ${lines} 行`);
  }
  if (!resolvedAny) failures.push(`${label}：evidence 指向的文件在仓库中不存在（${refs[0][1]}）`);
}

const statusList = [...counts.entries()].map(([key, value]) => `${key} ${value}`).join(' / ');
console.log(`条目总数 ${features.length}：${statusList}`);
if (shortNotes.length) {
  console.log(`\n简短 note ${shortNotes.length} 条（原生的原子 UI 项，可接受，列出备查）：`);
  console.log('  ' + shortNotes.slice(0, 10).join('、') + (shortNotes.length > 10 ? ` …… 等 ${shortNotes.length} 条` : ''));
}
if (driftWarnings.length) {
  console.log(`\n行号漂移 ${driftWarnings.length} 条（建议回写证据行号）：`);
  driftWarnings.slice(0, 8).forEach((line) => console.log('  WARN  ' + line));
  if (driftWarnings.length > 8) console.log(`  …… 其余 ${driftWarnings.length - 8} 条省略`);
}
if (failures.length) {
  console.log(`\n硬性失败 ${failures.length} 条：`);
  failures.forEach((line) => console.log('  FAIL  ' + line));
}
console.log(`\n${failures.length ? '未通过' : '通过'}：${features.length - failures.length}/${features.length} 条满足证据要求`);
if (failures.length) process.exitCode = 1;
