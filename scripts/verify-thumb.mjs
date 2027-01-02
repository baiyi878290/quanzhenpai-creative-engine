/**
 * 缩略图缓存门禁（卡片 6）
 *
 * 断言：
 *   ① 首次生成：真落盘、返回 cached=false，ffmpeg 只跑一次
 *   ② 第二次取同一张：命中缓存，不再拉起 ffmpeg
 *   ③ 同一张图并发 8 次：只跑一次（请求合并），其余拿到同一结果
 *   ④ 批量 20 张、并发上限 3：观测到的最大并发 ≤ 3，且全部成功
 *   ⑤ 源图被改（mtime/大小变化）：缓存键失效，重新生成而不是返回旧图
 *   ⑥ 非图片扩展名：thumb_unsupported，且不调用 ffmpeg
 *   ⑦ 源图不存在：thumb_file_missing
 *   ⑧ ffmpeg 失败：thumb_failed，且不留半成品文件
 *   ⑨ ffmpeg 产出 0 字节：判失败，不把空文件当缓存
 *   ⑩ 超体积上限：按最旧优先淘汰，总大小回落到上限内
 *   ⑪ 未注入执行器：thumb_unavailable（可读错误，不抛异常）
 *
 * 所有 ffmpeg 调用都注入假执行器，跑法：npm run verify:thumb
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureThumbs, ensureThumb, ensureThumbs, pruneCache, resetThumbs, thumbStats } from '../src/desktop/thumbCache.ts';

const checks = [];
const results = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message || '断言失败'); };

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-thumb-gate-'));
const CACHE = path.join(WORK, 'cache');
const SRC = path.join(WORK, 'src');
fs.mkdirSync(SRC, { recursive: true });

/** 造一张假源图（内容不重要，只看路径/大小/mtime） */
function makeSource(name, bytes = 4096) {
  const file = path.join(SRC, name);
  fs.writeFileSync(file, Buffer.alloc(bytes, 7));
  return file;
}

/** 假 ffmpeg：把输出路径（参数最后一项）写成一个非空文件，统计调用次数与并发峰值 */
function fakeRunner(options = {}) {
  const state = { calls: 0, active: 0, maxActive: 0, delay: options.delay ?? 0, bytes: options.bytes ?? 2048, fail: false };
  const runner = async (args) => {
    state.calls += 1;
    state.active += 1;
    state.maxActive = Math.max(state.maxActive, state.active);
    try {
      if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
      if (state.fail) return { ok: false, logs: ['Conversion failed!'] };
      const out = args[args.length - 1];
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, Buffer.alloc(state.bytes, 9));
      return { ok: true, logs: [] };
    } finally {
      state.active -= 1;
    }
  };
  runner.state = state;
  return runner;
}

/* ── ① 首次生成 ── */
check('① 首次生成：落盘 + cached=false，ffmpeg 只跑一次', async () => {
  resetThumbs();
  const runner = fakeRunner();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('a.jpg');
  const res = await ensureThumb({ file: src });
  assert(res.ok, `期望成功：${res.error?.code} ${res.error?.hint}`);
  assert(res.cached === false, `cached=${res.cached}`);
  assert(runner.state.calls === 1, `ffmpeg 调用 ${runner.state.calls} 次`);
  assert(res.file && fs.existsSync(res.file) && fs.statSync(res.file).size > 0, '缓存文件没有真正落盘');
  assert(String(res.url).startsWith('file:///'), `url=${res.url}`);
  return `calls=${runner.state.calls} bytes=${res.bytes}`;
});

/* ── ② 命中缓存 ── */
check('② 第二次取同一张：命中缓存，不再调用 ffmpeg', async () => {
  const runner = fakeRunner();
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('b.jpg');
  const first = await ensureThumb({ file: src });
  const second = await ensureThumb({ file: src });
  assert(first.ok && second.ok, '两次都要成功');
  assert(second.cached === true, `cached=${second.cached}`);
  assert(runner.state.calls === 1, `ffmpeg 调用 ${runner.state.calls} 次（应为 1）`);
  assert(first.file === second.file, '两次返回的缓存路径应一致');
  return `calls=${runner.state.calls} hits=${thumbStats().hits}`;
});

/* ── ③ 并发合并 ── */
check('③ 同一张图并发 8 次只跑一次 ffmpeg（请求合并）', async () => {
  const runner = fakeRunner({ delay: 30 });
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('c.jpg');
  const list = await Promise.all(Array.from({ length: 8 }, () => ensureThumb({ file: src })));
  assert(list.every((item) => item.ok), '8 次都要成功');
  assert(runner.state.calls === 1, `ffmpeg 调用 ${runner.state.calls} 次（应为 1）`);
  assert(thumbStats().coalesced >= 7, `coalesced=${thumbStats().coalesced}`);
  return `calls=${runner.state.calls} coalesced=${thumbStats().coalesced}`;
});

/* ── ④ 并发上限 ── */
check('④ 批量 20 张、并发上限 3：峰值并发 ≤ 3 且全部成功', async () => {
  const runner = fakeRunner({ delay: 15 });
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 3 });
  const files = Array.from({ length: 20 }, (_, index) => makeSource(`batch-${index}.png`, 1024 + index));
  const list = await ensureThumbs(files.map((file) => ({ file })));
  assert(list.length === 20, `返回 ${list.length} 条`);
  assert(list.every((item) => item.ok), `有失败：${list.filter((item) => !item.ok).map((item) => item.error?.code).join(',')}`);
  assert(runner.state.maxActive <= 3, `峰值并发 ${runner.state.maxActive}（应 ≤ 3）`);
  assert(runner.state.calls === 20, `ffmpeg 调用 ${runner.state.calls} 次`);
  return `peak=${runner.state.maxActive} calls=${runner.state.calls}`;
});

/* ── ⑤ 源图变化后失效 ── */
check('⑤ 源图改动后缓存失效：重新生成，不返回旧图', async () => {
  const runner = fakeRunner();
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('d.jpg', 2048);
  const first = await ensureThumb({ file: src });
  fs.writeFileSync(src, Buffer.alloc(4096, 3));
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(src, later, later);
  const second = await ensureThumb({ file: src });
  assert(first.ok && second.ok, '两次都要成功');
  assert(second.cached === false, `源图改了却命中旧缓存（cached=${second.cached}）`);
  assert(first.file !== second.file, '缓存键没有随源图变化');
  assert(runner.state.calls === 2, `ffmpeg 调用 ${runner.state.calls} 次（应为 2）`);
  return `keys=2 calls=${runner.state.calls}`;
});

/* ── ⑥ 非图片 ── */
check('⑥ 非图片扩展名：thumb_unsupported 且不调用 ffmpeg', async () => {
  const runner = fakeRunner();
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('clip.mp4');
  const res = await ensureThumb({ file: src });
  assert(!res.ok && res.error?.code === 'thumb_unsupported', `code=${res.error?.code}`);
  assert(runner.state.calls === 0, `不该调用 ffmpeg，实际 ${runner.state.calls} 次`);
  return `code=${res.error.code}`;
});

/* ── ⑦ 源图不存在 ── */
check('⑦ 源图不存在：thumb_file_missing', async () => {
  const runner = fakeRunner();
  resetThumbs();
  configureThumbs({ cacheDir: CACHE, ffmpeg: runner, concurrency: 4 });
  const res = await ensureThumb({ file: path.join(SRC, 'nope.jpg') });
  assert(!res.ok && res.error?.code === 'thumb_file_missing', `code=${res.error?.code}`);
  return `code=${res.error.code}`;
});

/* ── ⑧ ffmpeg 失败 ── */
check('⑧ ffmpeg 失败：thumb_failed，且不留半成品文件', async () => {
  const runner = fakeRunner();
  runner.state.fail = true;
  resetThumbs();
  const cacheDir = path.join(WORK, 'cache-fail');
  configureThumbs({ cacheDir, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('e.jpg');
  const res = await ensureThumb({ file: src });
  assert(!res.ok && res.error?.code === 'thumb_failed', `code=${res.error?.code}`);
  const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
  assert(leftovers.length === 0, `缓存目录残留：${leftovers.join(',')}`);
  assert(thumbStats().failed >= 1, '失败计数没有累加');
  return `code=${res.error.code} leftovers=0`;
});

/* ── ⑨ 0 字节产物 ── */
check('⑨ ffmpeg 产出 0 字节：判失败，不把空文件当缓存', async () => {
  const runner = fakeRunner({ bytes: 0 });
  resetThumbs();
  const cacheDir = path.join(WORK, 'cache-empty');
  configureThumbs({ cacheDir, ffmpeg: runner, concurrency: 4 });
  const src = makeSource('f.jpg');
  const res = await ensureThumb({ file: src });
  assert(!res.ok && res.error?.code === 'thumb_failed', `code=${res.error?.code}`);
  const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
  assert(leftovers.length === 0, `空产物被留下了：${leftovers.join(',')}`);
  return `code=${res.error.code}`;
});

/* ── ⑩ 体积淘汰 ── */
check('⑩ 超体积上限：按最旧优先淘汰，总大小回落到上限内', async () => {
  const dir = path.join(WORK, 'cache-prune');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  for (let i = 0; i < 10; i += 1) {
    const file = path.join(dir, `old-${i}.jpg`);
    fs.writeFileSync(file, Buffer.alloc(1000, 1));
    const stamp = new Date(now - (10 - i) * 60_000);
    fs.utimesSync(file, stamp, stamp);
  }
  const result = pruneCache(dir, 3000);
  const left = fs.readdirSync(dir);
  const bytes = left.reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
  assert(bytes <= 3000, `淘汰后仍有 ${bytes} 字节`);
  assert(result.removed === 7, `删除了 ${result.removed} 个（应为 7）`);
  // 最旧的先被删：old-0..old-6 应不在，old-7..old-9 应还在
  assert(!left.includes('old-0.jpg'), '最旧的没有被优先淘汰');
  assert(left.includes('old-9.jpg'), '最新的被误删');
  return `removed=${result.removed} bytes=${bytes}`;
});

/* ── ⑪ 未注入 ── */
check('⑪ 未注入执行器：thumb_unavailable（可读错误，不抛异常）', async () => {
  resetThumbs();
  const res = await ensureThumb({ file: makeSource('g.jpg') });
  assert(!res.ok && res.error?.code === 'thumb_unavailable', `code=${res.error?.code}`);
  assert(res.error.hint.length > 0, '没有给出可读原因');
  return res.error.hint;
});

/* ── 执行 ── */
for (const item of checks) {
  try {
    const detail = await item.fn();
    results.push({ name: item.name, ok: true });
    console.log(`PASS  ${item.name}${detail ? `  ${detail}` : ''}`);
  } catch (err) {
    results.push({ name: item.name, ok: false });
    console.log(`FAIL  ${item.name}  ${err.message}`);
  }
}
resetThumbs();
try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log(`${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
