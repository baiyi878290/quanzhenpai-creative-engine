/**
 * UI 素材归档校验（交付闸门）
 *
 * 校验 assets/ui 的 manifest 与实际文件是否一致、尺寸/格式/体积是否符合规范，
 * 以及页面是否存在 base64 内嵌。素材缺失或超标即失败，避免"图没进包"或"体积失控"。
 *
 * 用法：node scripts/verify-assets.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const UI_DIR = path.join(ROOT, 'src/desktop/renderer/assets/ui');
const MANIFEST = path.join(UI_DIR, 'manifest.json');
const LIMITS = { hero: 400 * 1024, default: 200 * 1024 };
let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
  if (!ok) failed += 1;
};

// 读取图片头判断真实格式与尺寸，不信任文件名
function probe(file) {
  const buf = fs.readFileSync(file);
  if (buf.slice(0, 4).toString('hex') === '52494646' && buf.slice(8, 12).toString() === 'WEBP') {
    const fmt = buf.slice(12, 16).toString();
    if (fmt === 'VP8X') {
      const w = 1 + buf.readUIntLE(24, 3);
      const h = 1 + buf.readUIntLE(27, 3);
      return { type: 'webp', w, h };
    }
    if (fmt === 'VP8 ') return { type: 'webp', w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    if (fmt === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { type: 'webp', w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  if (buf.slice(1, 4).toString() === 'PNG') return { type: 'png', w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) return { type: 'jpeg', w: 0, h: 0 };
  return { type: 'unknown', w: 0, h: 0 };
}

const manifestExists = fs.existsSync(MANIFEST);
check('manifest.json 存在', manifestExists, MANIFEST);
let manifest = { items: [] };
if (manifestExists) {
  try { manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch { /* 交给下一条断言 */ }
}
const items = Array.isArray(manifest.items) ? manifest.items : [];
check('manifest 可解析且 items 为数组', items.length > 0, `${items.length} 条`);

const required = ['id', 'file', 'size', 'usage', 'prompt', 'theme', 'bytes'];
const missingField = items.filter((it) => required.some((k) => it[k] === undefined || it[k] === ''));
check('每条素材字段齐全', missingField.length === 0, missingField.map((it) => it.id).join(','));

let sizeOk = true;
const sizeDetail = [];
let bytesOk = true;
let formatOk = true;
for (const it of items) {
  const file = path.join(UI_DIR, it.file);
  if (!fs.existsSync(file)) { sizeOk = false; sizeDetail.push(`${it.id}=缺失`); continue; }
  const p = probe(file);
  const hit = `${p.w}x${p.h}` === String(it.size);
  if (!hit) { sizeOk = false; sizeDetail.push(`${it.id}=${`${p.w}x${p.h}`}≠${it.size}`); }
  const stat = fs.statSync(file);
  const limit = it.file.includes('hero') ? LIMITS.hero : LIMITS.default;
  if (stat.size > limit) { bytesOk = false; sizeDetail.push(`${it.id}=${Math.round(stat.size / 1024)}KB>${limit / 1024}KB`); }
  if (stat.size !== it.bytes) sizeDetail.push(`${it.id}=bytes记录${it.bytes}/实际${stat.size}`);
  if (!it.file.endsWith('.webp') && !it.file.endsWith('.jpg')) formatOk = false;
}
check('声明尺寸与图片头一致', sizeOk, sizeDetail.join(' | '));
check('单张体积不超上限（hero 400KB / 其余 200KB）', bytesOk, sizeDetail.filter((s) => s.includes('KB>')).join(' | '));
check('素材为 webp 或 jpg', formatOk);

// 孤立文件：目录里存在但 manifest 未登记
const listed = new Set(items.map((it) => it.file));
const walk = (dir, base = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const rel = base ? `${base}/${e.name}` : e.name;
  if (e.isDirectory()) return walk(path.join(dir, e.name), rel);
  return e.name === 'manifest.json' ? [] : [rel];
});
const onDisk = fs.existsSync(UI_DIR) ? walk(UI_DIR) : [];
const orphans = onDisk.filter((f) => !listed.has(f));
check('无未登记的孤立素材', orphans.length === 0, orphans.join(','));

// base64 内嵌：>100KB 一律外链
const html = fs.readFileSync(path.join(ROOT, 'src/desktop/renderer/studio.html'), 'utf8');
const inlineCount = (html.match(/data:image\//g) || []).length;
check('页面无 base64 图片内嵌', inlineCount === 0, `${inlineCount} 处`);

// 总量控制
const total = onDisk.reduce((sum, f) => sum + fs.statSync(path.join(UI_DIR, f)).size, 0);
check('assets/ui 总体积 ≤ 4MB', total <= 4 * 1024 * 1024, `${(total / 1024).toFixed(0)}KB`);

// ── 清单完整性：出图清单里的每一项都必须落盘且被渲染层引用 ──
const EMPTY_IDS = ['projects', 'assets', 'skills', 'roles', 'ext', 'board', 'script', 'timeline'];
const COVER_IDS = Array.from({ length: 8 }, (_, i) => `cover-0${i + 1}`);
const jsSrc = fs.readFileSync(path.join(ROOT, 'src/desktop/renderer/studio.js'), 'utf8');
const referenced = (file) => html.includes(path.basename(file)) || jsSrc.includes(`'${path.basename(file, '.webp')}'`);

const emptyFiles = EMPTY_IDS.map((n) => `empty/empty-${n}.webp`);
const coverFiles = COVER_IDS.map((n) => `covers/${n}.webp`);
const missingEmpty = emptyFiles.filter((f) => !listed.has(f));
const unusedEmpty = emptyFiles.filter((f) => !referenced(f));
check('空态插画 8 张齐全且已接入页面', missingEmpty.length === 0 && unusedEmpty.length === 0,
  [...missingEmpty.map((f) => `${f}=缺失`), ...unusedEmpty.map((f) => `${f}=未引用`)].join(' | '));

const missingCover = coverFiles.filter((f) => !listed.has(f));
const unusedCover = coverFiles.filter((f) => !referenced(f));
check('模板封面 8 张齐全且已接入页面', missingCover.length === 0 && unusedCover.length === 0,
  [...missingCover.map((f) => `${f}=缺失`), ...unusedCover.map((f) => `${f}=未引用`)].join(' | '));

const heroFiles = ['hero/home-hero-dark.webp', 'hero/home-hero-light.webp'];
const missingHero = heroFiles.filter((f) => !listed.has(f));
check('hero 暗/亮两张齐全且亮色已接入页面',
  missingHero.length === 0 && html.includes('home-hero-light.webp'),
  missingHero.join(','));

console.log(`\n${failed === 0 ? `全部通过（${12}/${12}）` : `${failed} 条未通过`}`);
process.exit(failed === 0 ? 0 : 1);
