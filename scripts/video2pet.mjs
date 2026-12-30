/**
 * 桌面精灵动作素材管线：mp4 → 透明 webp 帧条 + meta.json
 *
 * 素材特性（实测）：h264/yuv420p 无 alpha，尺寸 640/720/960 混用，帧率 24/30 混用，
 * 背景分白灰底、纯蓝底、深绿底三类。因此这里按素材分别抠像，再统一归一化到 256 画布、
 * 24fps、角色占高 200px，最后按 ≤60 帧一段拼成横条 webp。
 *
 * 用法：
 *   node scripts/video2pet.mjs --check    # 只探测抠像覆盖率与包围盒，不写文件
 *   node scripts/video2pet.mjs            # 全量生成
 *   node scripts/video2pet.mjs --only think,work
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC_DIR = process.env.PET_SRC || 'C:\\Users\\Administrator\\Desktop\\全仔状态视频';
const OUT_DIR = path.join(ROOT, 'src/desktop/renderer/assets/pet/anim');

const FPS = 24;
const CANVAS = 224;
const CHAR_H = 176;           // 角色高度占画布 79%，脚底留 6px
const FOOT_PAD = 6;
const MAX_STRIP = 60;         // WebP 单图宽 16383px，224×60=13440 安全
const QUALITY = 72;

/**
 * 抠像策略：全部走 RGB 键 + despill 去溢色。
 * white 阈值放宽避免浅灰底残留，blue/green 用各自实测背景色。
 */
const KEYS = {
  white: 'format=rgba,colorkey=0xF4F4F4:0.12:0.04,despill=type=green',
  blue: 'format=rgba,colorkey=0x0000FA:0.14:0.02',
  green: 'format=rgba,colorkey=0x0A2B18:0.32:0.06,despill=type=green',
};

/** 素材 → 状态映射（映射变更只需改这里，其余流程不动） */
const CLIPS = [
  { file: '思考状态.mp4', state: 'think', key: 'white' },
  { file: '工作状态.mp4', state: 'work', key: 'white' },
  { file: '工作打字状态.mp4', state: 'work', key: 'white' },
  { file: '犯困状态.mp4', state: 'sad', key: 'white' },
  { file: '加油打气状态.mp4', state: 'joy', key: 'white' },
  { file: '打招呼.mp4', state: 'greet', key: 'white' },
  // 庆祝.mp4 背景是带渐变的绿幕，单色键抠不净（右下角残留 250+ 的绿斑），四角与中心不可兼得，不接入
  { file: '庆祝.mp4', state: 'celebrate', key: 'green', skip: '绿幕为渐变，单色键抠不净（右下残留）' },
  // 这两条左上角带平台水印，先涂成背景色再抠像
  { file: 'bc0cba84e405c55d3425ea30385986e5.mp4', state: 'angry', key: 'blue', cover: 'x=0:y=0:w=150:h=72' },
  { file: 'e295b2d0538a8de2858f9265fac322e1.mp4', state: 'happy', key: 'blue', cover: 'x=0:y=0:w=150:h=72' },
  // 该条背景是实景照片（四角为白墙/场景），色键无法抠净，不接入
  { file: '视频节点 1.mp4', state: 'happy', key: 'white', skip: '背景为实景，色键抠不净' },
  { file: '视频节点 1_(1).mp4', state: 'joy', key: 'white' },
  { file: '视频节点 1_(2).mp4', state: 'sad', key: 'white' },
  { file: '视频节点 1_(3).mp4', state: 'angry', key: 'white' },
  { file: '视频节点 1_(4).mp4', state: 'greet', key: 'white' },
  { file: '视频节点 1_(5).mp4', state: 'celebrate', key: 'white' },
];

function ff(args, { raw = false } = {}) {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args], {
    encoding: raw ? 'buffer' : 'utf8',
    maxBuffer: 1 << 28,
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout,
    stderr: String(result.stderr || ''),
  };
}

function probeDuration(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ], { encoding: 'utf8' });
  return Number(String(r.stdout || '0').trim()) || 0;
}

/** 底色填充值：把水印区域涂成背景色，抠像时一并去掉（仅左上角有平台水印的素材需要） */
const FILL = { white: '0xF4F4F4', blue: '0x0000FA', green: '0x0A2B18' };

const baseChain = (clip) => `scale=720:720:flags=lanczos,fps=${FPS},${clip.cover ? `drawbox=${clip.cover}:color=${FILL[clip.key]}:t=fill,` : ''}${KEYS[clip.key]}`;

/** 解一帧 720×720 的 rgba，用于精确求包围盒（cropdetect 在 8.x 单帧下不输出，故自行计算） */
function decodeRgba(file, clip, ts) {
  const r = ff([
    '-ss', String(ts), '-i', file, '-frames:v', '1',
    '-vf', `${baseChain(clip)},format=rgba`,
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
  ], { raw: true });
  const buf = r.stdout;
  return Buffer.isBuffer(buf) && buf.length === 720 * 720 * 4 ? buf : null;
}

function bboxOf(buf, size, threshold = 24) {
  let x0 = size;
  let y0 = size;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < size; y += 1) {
    const row = y * size * 4;
    for (let x = 0; x < size; x += 1) {
      if (buf[row + x * 4 + 3] <= threshold) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 < 0) return null;
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** 三个时间点取包围盒并集，避免只按中间帧裁切导致动作幅度被切掉 */
function detectBox(file, clip, duration) {
  let box = null;
  for (const ratio of [0.15, 0.5, 0.85]) {
    const buf = decodeRgba(file, clip, Math.max(0.1, duration * ratio));
    if (!buf) continue;
    const b = bboxOf(buf, 720);
    if (!b) continue;
    box = box
      ? {
        x: Math.min(box.x, b.x),
        y: Math.min(box.y, b.y),
        w: Math.max(box.x + box.w, b.x + b.w) - Math.min(box.x, b.x),
        h: Math.max(box.y + box.h, b.y + b.h) - Math.min(box.y, b.y),
      }
      : b;
  }
  if (!box) return null;
  // crop 宽高取偶数，避免后续编码对齐问题
  return {
    x: box.x % 2 ? box.x - 1 : box.x,
    y: box.y % 2 ? box.y - 1 : box.y,
    w: Math.min(720 - (box.x % 2 ? box.x - 1 : box.x), box.w + (box.w % 2)),
    h: Math.min(720 - (box.y % 2 ? box.y - 1 : box.y), box.h + (box.h % 2)),
  };
}

/** 抠像后平均 alpha（0–255），用来判断背景是否真的被扣干净 */
function meanAlpha(file, clip, mid) {
  const r = ff([
    '-ss', String(mid), '-i', file, '-frames:v', '1',
    '-vf', `${baseChain(clip)},alphaextract,scale=1:1:flags=area`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { raw: true });
  const buf = r.stdout;
  return buf && buf.length ? buf[0] : null;
}

/** 抠像后取一帧的 rgba（小尺寸）用于首尾接缝比较 */
function sampleFrame(file, clip, ts, last = false) {
  const size = 48;
  const args = ['-v', 'error'];
  if (last) args.push('-sseof', '-0.08');
  else args.push('-ss', String(ts));
  args.push('-i', file, '-frames:v', '1',
    '-vf', `${baseChain(clip)},scale=${size}:${size}:flags=area`,
    '-f', 'rawvideo', '-pix_fmt', 'rgba', '-');
  const r = spawnSync('ffmpeg', args, { encoding: 'buffer', maxBuffer: 1 << 26 });
  return Buffer.isBuffer(r.stdout) && r.stdout.length === size * size * 4 ? r.stdout : null;
}

/** 首尾帧接缝：只统计角色区域（alpha > 25%）的颜色差 */
function seamDiff(a, b) {
  if (!a || !b) return null;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i + 3] < 64 && b[i + 3] < 64) continue;
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 1;
  }
  return n ? sum / n / 3 : 0;
}

function countFrames(file, chain) {
  const r = ff(['-i', file, '-vf', chain, '-f', 'null', '-']);
  const matches = [...r.stderr.matchAll(/frame=\s*(\d+)/g)];
  return matches.length ? Number(matches[matches.length - 1][1]) : 0;
}

function normalizeChain(box) {
  const crop = `crop=${box.w}:${box.h}:${box.x}:${box.y}`;
  const fit = `scale=${CANVAS - 10}:${CHAR_H}:force_original_aspect_ratio=decrease:flags=lanczos`;
  const pad = `pad=${CANVAS}:${CANVAS}:(ow-iw)/2:${CANVAS - CHAR_H - FOOT_PAD}:color=#00000000`;
  return `${crop},${fit},${pad}`;
}

function analyze(clip) {
  const file = path.join(SRC_DIR, clip.file);
  if (!fs.existsSync(file)) return { ...clip, missing: true };
  const duration = probeDuration(file);
  const mid = Math.max(0.2, duration / 2);
  const box = detectBox(file, clip, duration);
  const alpha = meanAlpha(file, clip, mid);
  const first = sampleFrame(file, clip, 0);
  const last = sampleFrame(file, clip, 0, true);
  const seam = seamDiff(first, last);
  const midShot = sampleFrame(file, clip, mid);
  const corners = midShot
    ? [midShot[2 * 48 * 4 + 2 * 4 + 3], midShot[2 * 48 * 4 + 45 * 4 + 3], midShot[45 * 48 * 4 + 2 * 4 + 3], midShot[45 * 48 * 4 + 45 * 4 + 3], midShot[24 * 48 * 4 + 24 * 4 + 3]]
    : null;
  return { ...clip, duration, box, alpha, seam, corners };
}

function build(clip, info) {
  const file = path.join(SRC_DIR, clip.file);
  const chain = `${baseChain(clip)},${normalizeChain(info.box)}`;
  const frames = countFrames(file, chain);
  if (!frames) throw new Error(`${clip.file} 未取到任何帧`);
  const dir = path.join(OUT_DIR, clip.state);
  fs.mkdirSync(dir, { recursive: true });
  const variant = nextVariantId(dir);
  const strips = [];
  for (let start = 0, index = 1; start < frames; start += MAX_STRIP, index += 1) {
    const count = Math.min(MAX_STRIP, frames - start);
    const name = `${variant}-strip-${index}.webp`;
    const vf = `${chain},select='between(n,${start},${start + count - 1})',setpts=N/(${FPS}*TB),tile=${count}x1`;
    const r = ff([
      '-i', file, '-vf', vf, '-frames:v', '1', '-an',
      '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(QUALITY),
      '-compression_level', '6', '-pix_fmt', 'yuva420p',
      path.join(dir, name),
    ]);
    if (!r.ok) throw new Error(`${clip.file} 第 ${index} 段编码失败：${r.stderr.split('\n').slice(-3).join(' ')}`);
    strips.push({ file: name, start, count });
  }
  const variantMeta = {
    id: variant,
    source: clip.file,
    fps: FPS,
    frames,
    durationMs: Math.round((frames / FPS) * 1000),
    fade: (info.seam || 0) > 8 ? 2 : 0,
    strips,
  };
  writeStateMeta(clip.state, variantMeta);
  return variantMeta;
}

/** 变体编号按已有 meta 里的变体数递增（素材没有子目录，不能按目录算） */
function nextVariantId(dir) {
  const metaPath = path.join(dir, 'meta.json');
  if (!fs.existsSync(metaPath)) return 'v1';
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    return `v${(meta.variants || []).length + 1}`;
  } catch {
    return 'v1';
  }
}

function writeStateMeta(state, variant) {
  const dir = path.join(OUT_DIR, state);
  const metaPath = path.join(dir, 'meta.json');
  let meta = { state, canvas: CANVAS, variants: [] };
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      meta.canvas = CANVAS;
      meta.variants = Array.isArray(meta.variants) ? meta.variants : [];
    } catch {
      meta = { state, canvas: CANVAS, variants: [] };
    }
  }
  meta.variants = meta.variants.filter((v) => v.id !== variant.id);
  meta.variants.push(variant);
  meta.variants.sort((a, b) => a.id.localeCompare(b.id));
  fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
}

/** 清掉某个状态目录下的旧产物（只删本脚本生成的 webp 与 meta.json） */
function resetState(state) {
  const dir = path.join(OUT_DIR, state);
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (/^v\d+-strip-\d+\.webp$/.test(f) || f === 'meta.json') fs.unlinkSync(path.join(dir, f));
  }
}

function resetStateDirs() {
  if (!fs.existsSync(OUT_DIR)) return;
  for (const name of fs.readdirSync(OUT_DIR)) {
    const dir = path.join(OUT_DIR, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (/^v\d+-strip-\d+\.webp$/.test(f) || f === 'meta.json') fs.unlinkSync(path.join(dir, f));
    }
  }
}

const argv = process.argv.slice(2);
const checkOnly = argv.includes('--check');
const onlyArg = argv.find((a) => a.startsWith('--only'));
const only = onlyArg ? (onlyArg.split('=')[1] || argv[argv.indexOf(onlyArg) + 1] || '').split(',').filter(Boolean) : null;
const clips = only ? CLIPS.filter((c) => only.includes(c.state)) : CLIPS;

if (!checkOnly) {
  // 指定 --only 时只清对应状态，避免把其它状态的产物一起删掉
  if (only) for (const state of only) resetState(state);
  else resetStateDirs();
}

let total = 0;
const rows = [];
for (const clip of clips) {
  if (clip.skip) {
    console.log(`SKIP  ${clip.file.padEnd(28)} ${clip.skip}`);
    continue;
  }
  const info = analyze(clip);
  if (info.missing) {
    console.log(`SKIP  ${clip.file} 不存在`);
    continue;
  }
  if (!info.box) {
    console.log(`FAIL  ${clip.file} 抠像后找不到角色（可能整幅被扣掉）`);
    continue;
  }
  const alphaPct = info.alpha === null ? 'n/a' : `${((info.alpha / 255) * 100).toFixed(1)}%`;
  if (checkOnly) {
    rows.push({ file: clip.file, state: clip.state, key: clip.key, box: `${info.box.w}x${info.box.h}`, alphaPct, seam: info.seam?.toFixed(1) });
    console.log(`${clip.state.padEnd(9)} ${clip.file.padEnd(28)} key=${clip.key.padEnd(5)} bbox=${info.box.w}x${info.box.h} 保留=${alphaPct} 角=${info.corners?.join('/')} 接缝=${info.seam?.toFixed(1)}`);
    continue;
  }
  const meta = build(clip, info);
  const bytes = meta.strips.reduce((sum, s) => sum + fs.statSync(path.join(OUT_DIR, clip.state, s.file)).size, 0);
  total += bytes;
  console.log(`OK    ${clip.state.padEnd(9)} ${meta.id} ${String(meta.frames).padStart(3)}帧 ${meta.durationMs}ms fade=${meta.fade} ${(bytes / 1024).toFixed(0)}KB  (${clip.file})`);
}

if (checkOnly) {
  console.log(`\n共 ${rows.length} 条；保留率明显低于 15% 或高于 95% 的条目需要单独调 KEY 阈值`);
} else {
  console.log(`\n产物总量 ${(total / 1024 / 1024).toFixed(2)}MB → ${path.relative(ROOT, OUT_DIR)}`);
}
