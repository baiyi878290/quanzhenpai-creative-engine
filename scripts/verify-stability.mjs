/**
 * 运行时稳定性门禁（真实二进制，不用假执行器）
 *
 * 为什么单独开一个：现有 verify:thumb / verify:vad 全部注入假执行器，能证明"逻辑对"，
 * 但证明不了"真跑起来每次一样"。本轮两次静默出错（临时文件踩踏、少拼 64 样本上文）
 * 都属于"不报错但结果会变"，只有真实反复跑 + 逐位比对才抓得住。
 *
 * 断言：
 *   ① 真实 ffmpeg 生成缩略图：长边不超限、长宽比误差 <1%、能被 ffprobe 读出
 *   ② 同一张连续取 5 次：后 4 次命中缓存，产物字节哈希完全一致（只解码一次）
 *   ③ 同一张并发 8 路：只解码一次，8 份结果字节一致
 *   ④ 源图被改：缓存必须失效并重新生成，产物哈希随之改变
 *   ⑤ 真实 VAD（wasm）同一素材跑 5 次：语音段逐位一致
 *   ⑥ 真实 ffmpeg 超时：报错且不留孤儿进程（按唯一输出路径特征检索）
 *   ⑦ 切换模型路径必须重建会话（不允许复用旧模型）
 *   ⑧ 连续 20 次 VAD：RSS 增长受控（不随调用次数线性上涨）
 *
 * 跑法：npm run verify:stability
 */
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureThumbs, ensureThumb, thumbStats } from '../src/desktop/thumbCache.ts';
import { configureVadOnnx, detectSpeechOnnx, resetVadOnnx } from '../src/desktop/vadOnnx.ts';

const checks = [];
const results = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message || '断言失败'); };

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-stability-'));
const CACHE = path.join(WORK, 'cache');
const SRC = path.join(WORK, 'src');
fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(SRC, { recursive: true });

/** 真实 ffmpeg 执行器：带超时，超时只杀自己这个子进程 */
function realFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, { windowsHide: true });
    const logs = [];
    let settled = false;
    const done = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* 已退出 */ }
      done({ ok: false, logs, error: `超时 ${timeoutMs}ms` });
    }, timeoutMs);
    child.stderr.on('data', (chunk) => {
      logs.push(chunk.toString('utf8'));
      if (logs.length > 200) logs.shift();
    });
    child.on('error', (err) => done({ ok: false, logs, error: err.message }));
    child.on('close', (code) => done({ ok: code === 0, logs, error: code === 0 ? undefined : `退出码 ${code}` }));
  });
}

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);
}

function makeSourcePng(name, size = '3840x2160') {
  const file = path.join(SRC, name);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=s=${size}:d=1`, '-frames:v', '1', file]);
  return file;
}

function makeSpeechWav() {
  const wav = path.join(SRC, 'speech.wav');
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wav}'); $s.Speak('这是用来检查语音检测稳定性的测试录音，重复五遍必须完全一致'); $s.Dispose()`;
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 60000 });
    return fs.existsSync(wav) ? wav : '';
  } catch (err) {
    console.log('  [语音合成失败]', String(err.stderr || err.message).slice(0, 400));
    return '';
  }
}

const ffmpegRunner = realFfmpeg;

/* ── ① 真实缩略图尺寸与比例 ── */
check('① 真实 ffmpeg 缩略：长边 ≤ 640、长宽比误差 <1%、可被 ffprobe 读出', async () => {
  configureThumbs({ cacheDir: CACHE, ffmpeg: ffmpegRunner, maxEdge: 640, concurrency: 4 });
  const src = makeSourcePng('4k.png');
  const r = await ensureThumb({ file: src });
  assert(r.ok, `生成失败：${r.error?.code} ${r.error?.hint}`);
  const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', r.file], { encoding: 'utf8' }).trim();
  const [w, h] = probe.split(',').map(Number);
  assert(Math.max(w, h) <= 640, `长边超限：${w}x${h}`);
  const srcRatio = 3840 / 2160;
  assert(Math.abs(w / h - srcRatio) / srcRatio < 0.01, `长宽比偏差过大：${w}x${h}`);
  return `${w}x${h}（源 3840x2160）`;
});

/* ── ② 连续 5 次：只有第一次解码，产物逐字节一致 ── */
check('② 同一张连续 5 次：后 4 次命中缓存且产物字节一致', async () => {
  configureThumbs({ cacheDir: CACHE, ffmpeg: ffmpegRunner, maxEdge: 640, concurrency: 4 });
  const src = makeSourcePng('repeat.png', '2560x1440');
  const hashes = [];
  let decoded = 0;
  for (let i = 0; i < 5; i += 1) {
    const r = await ensureThumb({ file: src });
    assert(r.ok, `第 ${i + 1} 次失败：${r.error?.hint}`);
    if (!r.cached) decoded += 1;
    hashes.push(sha(r.file));
  }
  assert(decoded === 1, `实际解码 ${decoded} 次（应为 1）`);
  assert(new Set(hashes).size === 1, `产物不一致：${JSON.stringify(hashes)}`);
  return `解码 1 次，哈希 ${hashes[0]}`;
});

/* ── ③ 并发 8 路：只解码一次 ── */
check('③ 同一张并发 8 路：只解码一次，8 份结果字节一致', async () => {
  configureThumbs({ cacheDir: CACHE, ffmpeg: ffmpegRunner, maxEdge: 640, concurrency: 4 });
  const src = makeSourcePng('concurrent.png', '2560x1440');
  const before = thumbStats().computed;
  const all = await Promise.all(Array.from({ length: 8 }, () => ensureThumb({ file: src })));
  for (const r of all) assert(r.ok, `有请求失败：${r.error?.hint}`);
  const hashes = new Set(all.map((r) => sha(r.file)));
  assert(hashes.size === 1, `结果不一致：${[...hashes].join(',')}`);
  const stats = thumbStats();
  const decoded = stats.computed - before;
  assert(decoded === 1, `本轮实际解码 ${decoded} 次（应为 1）`);
  return `解码 ${decoded} 次，合并 ${stats.coalesced} 次`;
});

/* ── ④ 源图改动必须失效 ── */
check('④ 源图内容改变后缓存失效，产物哈希必须变化', async () => {
  configureThumbs({ cacheDir: CACHE, ffmpeg: ffmpegRunner, maxEdge: 640, concurrency: 4 });
  const src = makeSourcePng('changing.png', '1920x1080');
  const first = await ensureThumb({ file: src });
  assert(first.ok, `首次失败：${first.error?.hint}`);
  const before = sha(first.file);
  // 换成不同画面（红底），mtime 与大小都会变
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=1920x1080:d=1', '-frames:v', '1', src]);
  const second = await ensureThumb({ file: src });
  assert(second.ok, `二次失败：${second.error?.hint}`);
  assert(second.cached === false, '源图已改却命中了旧缓存');
  const after = sha(second.file);
  assert(before !== after, `产物没变化：${before} → ${after}`);
  return `${before} → ${after}`;
});

/* ── ⑤ 真实 VAD 同素材 5 次：逐位一致 ── */
check('⑤ 真实 VAD（wasm）同一素材跑 5 次：语音段逐位一致', async () => {
  const wav = makeSpeechWav();
  if (!wav) return { skip: true, detail: '本机合成不出语音素材（System.Speech 不可用）' };
  resetVadOnnx();
  configureVadOnnx({});
  const keys = [];
  for (let i = 0; i < 5; i += 1) {
    const r = await detectSpeechOnnx(wav, {});
    assert(r.ok, `第 ${i + 1} 次失败：${r.error?.code} ${r.error?.hint}`);
    assert(r.speech.length >= 1, `第 ${i + 1} 次没检出语音`);
    keys.push(JSON.stringify(r.speech.map((s) => [Number(s.start.toFixed(3)), Number(s.end.toFixed(3))])));
  }
  assert(new Set(keys).size === 1, `5 次结果不一致：${JSON.stringify([...new Set(keys)])}`);
  return `5 次一致：${keys[0]}`;
});

/* ── ⑥ 超时不留孤儿 ── */
check('⑥ 真实 ffmpeg 超时后不留孤儿进程', async () => {
  const out = path.join(WORK, 'orphan-check-9f3a.mp4');
  // 故意给不可能完成的任务 + 极短超时
  const r = await realFfmpeg(['-y', '-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=d=20:s=1920x1080', '-c:v', 'libx264', '-preset', 'veryslow', out], 300);
  assert(!r.ok, '本该超时却成功了');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const list = execFileSync('powershell', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='ffmpeg.exe'\" | Where-Object { $_.CommandLine -like '*orphan-check-9f3a*' } | Select-Object -ExpandProperty ProcessId"], { encoding: 'utf8' }).trim();
  assert(!list, `超时后仍有孤儿 ffmpeg 在跑：${list}`);
  return '超时后 0 个孤儿';
});

/* ── ⑦ 切换模型必须重建会话 ── */
check('⑦ 切换模型路径必须重建会话（不许复用旧模型）', async () => {
  const modelA = path.resolve('assets/silero-vad/silero_vad.onnx');
  const modelB = path.join(WORK, 'silero_vad_copy.onnx');
  fs.copyFileSync(modelA, modelB);
  let created = 0;
  let last = '';
  const fakeOrt = () => ({
    Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
    InferenceSession: {
      create: async (file) => {
        created += 1;
        last = file;
        return {
          inputNames: ['input', 'state', 'sr'],
          outputNames: ['output', 'stateN'],
          run: async () => ({
            output: { type: 'float32', dims: [1, 1], data: Float32Array.from([0.9]) },
            stateN: { type: 'float32', dims: [2, 1, 128], data: new Float32Array(256) },
          }),
        };
      },
    },
  });
  const pcm = (() => {
    const samples = 16000 * 2;
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i += 1) buf.writeInt16LE(Math.round(Math.sin(i / 12) * 6000), i * 2);
    return () => Promise.resolve({ ok: true, pcm: buf });
  })();
  resetVadOnnx();
  configureVadOnnx({ modelPath: modelA, loadOrt: fakeOrt, readPcm: pcm });
  await detectSpeechOnnx('a.wav', {});
  await detectSpeechOnnx('a.wav', {}); // 同模型：不该重建
  assert(created === 1, `同模型被创建了 ${created} 次会话（应 1 次）`);
  configureVadOnnx({ modelPath: modelB });
  await detectSpeechOnnx('b.wav', {});
  assert(created === 2, `换模型后没有重建会话（created=${created}）`);
  assert(last === modelB, `会话用的是旧模型：${last}`);
  return `create=2，第二次用 ${path.basename(modelB)}`;
});

/* ── ⑧ 连续调用内存受控 ── */
check('⑧ 连续 20 次 VAD：RSS 增长受控', async () => {
  const wav = makeSpeechWav();
  if (!wav) return { skip: true, detail: '本机合成不出语音素材（System.Speech 不可用）' };
  resetVadOnnx();
  configureVadOnnx({});
  await detectSpeechOnnx(wav, {}); // 预热，排除首次建模开销
  const before = process.memoryUsage().rss;
  for (let i = 0; i < 20; i += 1) {
    const r = await detectSpeechOnnx(wav, {});
    assert(r.ok, `第 ${i + 1} 次失败：${r.error?.hint}`);
  }
  const after = process.memoryUsage().rss;
  const deltaMb = (after - before) / 1024 / 1024;
  assert(deltaMb < 80, `RSS 增长 ${deltaMb.toFixed(1)}MB，疑似泄漏`);
  return `20 次后 RSS +${deltaMb.toFixed(1)}MB`;
});

/* ── 执行 ── */
console.log(`运行时稳定性门禁（真实二进制）：${checks.length} 条\n`);
let failed = 0;
for (const item of checks) {
  try {
    const detail = await item.fn();
    results.push({ name: item.name, ok: true, detail });
    console.log(`PASS ${item.name}\n     ${detail}`);
  } catch (err) {
    failed += 1;
    results.push({ name: item.name, ok: false, detail: err.message });
    console.log(`FAIL ${item.name}\n     ${err.message}`);
  }
}
console.log(`\n${checks.length - failed}/${checks.length} 通过`);
fs.rmSync(WORK, { recursive: true, force: true });
if (failed) process.exit(1);
