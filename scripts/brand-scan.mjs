/**
 * 品牌字眼扫描（交付闸门）
 *
 * 交付物中不允许出现参照产品的品牌名与域名。扫描源码、脚本、文档与配置；
 * 依赖、构建产物、版本库元数据默认跳过（用 --all 可全量）。
 *
 * 用法：
 *   node scripts/brand-scan.mjs            # 扫描交付范围
 *   node scripts/brand-scan.mjs --all      # 含 .trae 等开发期目录
 *   node scripts/brand-scan.mjs --tokens=a,b
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const tokenArg = argv.find((item) => item.startsWith('--tokens='));
// 词表不入库：默认从忽略文件读取，避免本脚本自身成为残留点
const tokenFile = path.join(ROOT, '.brand-tokens.json');
const tokens = (tokenArg ? tokenArg.slice('--tokens='.length).split(',') : (() => {
  try { return JSON.parse(fs.readFileSync(tokenFile, 'utf8')); } catch { return []; }
})()).map((item) => String(item).trim()).filter(Boolean);

const SKIP_DIRS = new Set(['node_modules', '.git', 'release', 'release-test', 'dist', 'dist-desktop', '.screenshots']);
const EXT = new Set(['.ts', '.js', '.mjs', '.cjs', '.json', '.html', '.css', '.md', '.iss', '.yml', '.yaml']);

if (!tokens.length) {
  console.error(`未提供词表：请用 --tokens=... 或在 ${tokenFile} 中写入数组`);
  process.exit(2);
}

const hits = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (!ALL && entry.name === '.trae') continue;
      walk(full);
      continue;
    }
    if (!EXT.has(path.extname(entry.name).toLowerCase())) continue;
    let text = '';
    try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
    const lower = text.toLowerCase();
    for (const token of tokens) {
      let index = lower.indexOf(token.toLowerCase());
      let count = 0;
      while (index >= 0) {
        count += 1;
        index = lower.indexOf(token.toLowerCase(), index + token.length);
      }
      if (count) hits.push({ file: path.relative(ROOT, full), token, count });
    }
  }
}
walk(ROOT);

if (!hits.length) {
  console.log(`品牌字眼扫描通过：0 处命中（范围${ALL ? '含 .trae' : '交付目录'}，词表 ${tokens.length} 项）`);
  process.exit(0);
}
console.log(`品牌字眼扫描未通过：${hits.length} 个文件命中`);
for (const hit of hits.slice(0, 40)) console.log(`  ${hit.file}  ${hit.token} x${hit.count}`);
process.exit(1);
