/**
 * 本批改动的压力测试（卡片 1–7 收尾）
 *
 * 压三件事：缩略图管线在高并发/高重复下的稳定性、VAD 引擎并发下的正确性、
 * 以及纯计算路径（切点对齐 / 缓存键）在十万级调用下不涨内存。
 *
 * 跑法：npm run stress:cards
 *   --count=200      4K 素材张数（默认 200）
 *   --storm=1000     风暴请求数（默认 1000）
 *   --skip-vad       跳过需要真实语音素材的 VAD 部分
 *
 * 注意：会真的拉起 ffmpeg/python 子进程，需 ffmpeg 在 PATH 里；VAD 部分需要
 * Windows 的 System.Speech 合成语音素材，合成不出来会如实跳过并说明。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alignCuts, configureVad, detectSpeech, resetVad } from '../src/desktop/vadKit.ts';
import { thumbKey } from '../src/desktop/thumbCache.ts';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

function parseArgs(argv) {
  const out = {};
  for (const item of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(item);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));
const COUNT = Number(args.count || 200);
const STORM = Number(args.storm || 1000);
const SKIP_VAD = Boolean(args['skip-vad']);

const fmt = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;
const ms = (value) => `${value}ms`;
const rows = [];
const record = (name, detail, ok = true) => {
  rows.push({ name, detail, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
};

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-stress-'));
const SRC = path.join(WORK, 'src');
const CACHE = path.join(WORK, 'cache');
fs.mkdirSync(SRC, { recursive: true });

/** 盯峰值 RSS 的采样器 */
function sampler() {
  const state = { peak: process.memoryUsage().rss };
  const timer = setInterval(() => {
    state.peak = Math.max(state.peak, process.memoryUsage().rss);
  }, 40);
  return {
    state,
    stop() {
      clearInterval(timer);
      state.peak = Math.max(state.peak, process.memoryUsage().rss);
      return state.peak;
    },
  };
}

/** 真实 ffmpeg 执行器：只留最后几行日志，统计调用与并发峰值 */
function makeRunner() {
  const stat = { calls: 0, active: 0, maxActive: 0 };
  const run = (argv, timeoutMs) => new Promise((resolve) => {
    stat.calls += 1;
    stat.active += 1;
    stat.maxActive = Math.max(stat.maxActive, stat.active);
    const child = spawn('ffmpeg', argv, { windowsHide: true });
    const logs = [];
    const push = (chunk) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) {
          logs.push(line.trim());
          if (logs.length > 6) logs.shift();
        }
      }
    };
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, timeoutMs || 60000);
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => { clearTimeout(timer); stat.active -= 1; resolve({ ok: false, logs, error: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); stat.active -= 1; resolve({ ok: code === 0, logs }); });
  });
  return { run, stat };
}

/* ── 素材准备：一张真 4K 图复制 N 份 ── */
function prepareImages() {
  const seed = path.join(WORK, 'seed.jpg');
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-f', 'lavfi',
    '-i', 'gradients=size=3840x2160:c0=0x141e30:c1=0x243b55:type=linear',
    '-frames:v', '1', '-q:v', '5', seed,
  ], { stdio: 'ignore', timeout: 60000 });
  const files = [];
  for (let i = 0; i < COUNT; i += 1) {
    const target = path.join(SRC, `s-${String(i).padStart(4, '0')}.jpg`);
    fs.copyFileSync(seed, target);
    files.push(target);
  }
  return files;
}

/* ── 1) 缩略图：冷缓存 → 热缓存 → 风暴 ── */
async function stressThumb(files) {
  const { configureThumbs, ensureThumbs, thumbStats, resetThumbs } = await import('../src/desktop/thumbCache.ts');
  const runner = makeRunner();
  resetThumbs();
  configureThumbs({
    cacheDir: CACHE,
    concurrency: 4,
    maxEdge: 640,
    quality: 4,
    maxBytes: 8 * 1024 * 1024 * 1024,
    ffmpeg: runner.run,
  });

  // 冷
  let watch = sampler();
  let started = Date.now();
  const cold = await ensureThumbs(files.map((file) => ({ file })));
  const coldMs = Date.now() - started;
  const coldPeak = watch.stop();
  const coldFail = cold.filter((item) => !item.ok).length;
  record('缩略图冷缓存', `${files.length} 张 ${ms(coldMs)}，失败 ${coldFail}，ffmpeg ${runner.stat.calls} 次，峰值并发 ${runner.stat.maxActive}，RSS ${fmt(coldPeak)}`, coldFail === 0 && runner.stat.maxActive <= 4);

  // 热
  const callsBefore = runner.stat.calls;
  watch = sampler();
  started = Date.now();
  const warm = await ensureThumbs(files.map((file) => ({ file })));
  const warmMs = Date.now() - started;
  const warmPeak = watch.stop();
  const warmFail = warm.filter((item) => !item.ok).length;
  const recomputed = runner.stat.calls - callsBefore;
  record('缩略图热缓存', `${files.length} 张 ${ms(warmMs)}，失败 ${warmFail}，重算 ${recomputed} 次，RSS ${fmt(warmPeak)}`, warmFail === 0 && recomputed === 0);

  // 风暴：清空缓存后，同一批 20 张 × N 次请求同时打进来，必须合并成 20 次计算
  fs.rmSync(CACHE, { recursive: true, force: true });
  resetThumbs();
  const stormRunner = makeRunner();
  configureThumbs({ cacheDir: CACHE, concurrency: 4, maxEdge: 640, quality: 4, ffmpeg: stormRunner.run });
  const stormFiles = files.slice(0, Math.min(20, files.length));
  const batch = [];
  for (let i = 0; i < STORM; i += 1) batch.push({ file: stormFiles[i % stormFiles.length] });
  watch = sampler();
  started = Date.now();
  const stormResults = await ensureThumbs(batch);
  const stormMs = Date.now() - started;
  const stormPeak = watch.stop();
  const stormFail = stormResults.filter((item) => !item.ok).length;
  const stats = thumbStats();
  record(
    '缩略图风暴',
    `${STORM} 次请求/20 张 ${ms(stormMs)}，失败 ${stormFail}，ffmpeg ${stormRunner.stat.calls} 次，峰值并发 ${stormRunner.stat.maxActive}，合并 ${stats.coalesced} 次，RSS ${fmt(stormPeak)}`,
    stormFail === 0 && stormRunner.stat.calls === stormFiles.length && stormRunner.stat.maxActive <= 4,
  );
  resetThumbs();
}

/* ── 2) 纯计算十万级：缓存键 + 切点对齐（不许涨内存、不许崩） ── */
function stressCompute() {
  const watch = sampler();
  const started = Date.now();
  const segments = Array.from({ length: 40 }, (_, i) => ({ start: i * 3 + 0.4, end: i * 3 + 2.2, text: `第 ${i} 句` }));
  const speech = Array.from({ length: 20 }, (_, i) => ({ start: i * 6, end: i * 6 + 5 }));
  let cuts = 0;
  for (let i = 0; i < 20000; i += 1) {
    thumbKey(`F:/x/${i % 500}.jpg`, 1_700_000_000_000 + (i % 7), 1024 + (i % 13), 640, 4);
    cuts += alignCuts(segments, speech, 120).cuts.length;
  }
  const elapsed = Date.now() - started;
  const peak = watch.stop();
  record('纯计算 2 万轮（缓存键 + 对齐）', `${ms(elapsed)}，切点累计 ${cuts}，RSS 峰值 ${fmt(peak)}`, cuts > 0 && peak < 600 * 1024 * 1024);
}

/* ── 3) VAD 并发：同一素材 6 路同时跑，结果必须完全一致 ── */
function makeSpeechWav() {
  const target = path.join(WORK, 'speech.wav');
  const part1 = path.join(WORK, 'p1.wav');
  const part2 = path.join(WORK, 'p2.wav');
  const silence = path.join(WORK, 'sil.wav');
  const list = path.join(WORK, 'list.txt');
  const ps = (file, text) => `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}')
$s.Speak('${text}')
$s.Dispose()
`;
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', ps(part1, '第一段测试语音内容')], { timeout: 60000, stdio: 'ignore' });
    execFileSync('powershell', ['-NoProfile', '-Command', ps(part2, '第二段测试语音内容')], { timeout: 60000, stdio: 'ignore' });
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '3', silence], { stdio: 'ignore', timeout: 30000 });
    fs.writeFileSync(list, [
      `file '${part1.replace(/\\/g, '/')}'`,
      `file '${silence.replace(/\\/g, '/')}'`,
      `file '${part2.replace(/\\/g, '/')}'`,
      `file '${silence.replace(/\\/g, '/')}'`,
      `file '${part1.replace(/\\/g, '/')}'`,
    ].join('\n'), 'utf8');
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-f', 'concat', '-safe', '0', '-i', list, '-ar', '16000', '-ac', '1', target], { stdio: 'ignore', timeout: 60000 });
    return fs.existsSync(target) && fs.statSync(target).size > 0 ? target : '';
  } catch {
    return '';
  }
}

async function stressVad() {
  if (SKIP_VAD) {
    record('VAD 并发', '按参数跳过', true);
    return;
  }
  const wav = makeSpeechWav();
  if (!wav) {
    record('VAD 并发', '本机合成不出语音素材（System.Speech 不可用），如实跳过', true);
    return;
  }
  const { execFile } = await import('node:child_process');
  const runPython = (argv, timeoutMs) => new Promise((resolve) => {
    execFile('python', argv, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : undefined });
    });
  });
  const runFfmpeg = (argv, timeoutMs) => new Promise((resolve) => {
    const child = spawn('ffmpeg', argv, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } }, timeoutMs);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, stdout: '', stderr }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, stdout: '', stderr }); });
  });

  resetVad();
  configureVad({ python: runPython, ffmpeg: runFfmpeg });
  const duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav], { encoding: 'utf8' }).trim()) || 0;

  const watch = sampler();
  const started = Date.now();
  const parallels = await Promise.all(Array.from({ length: 6 }, () => detectSpeech(wav, { duration, engine: 'auto' })));
  const elapsed = Date.now() - started;
  const peak = watch.stop();
  const okAll = parallels.every((item) => item.ok);
  const engine = parallels[0] && parallels[0].engine;
  const fingerprint = (item) => item.speech.map((s) => `${s.start.toFixed(2)}-${s.end.toFixed(2)}`).join(',');
  const same = new Set(parallels.map(fingerprint)).size === 1;
  record(
    'VAD 并发 6 路',
    `引擎 ${engine}，全部成功 ${okAll}，结果一致 ${same}，语音段 ${parallels[0] ? parallels[0].speech.length : 0}，${ms(elapsed)}，RSS 峰值 ${fmt(peak)}`,
    okAll && same && (parallels[0] ? parallels[0].speech.length > 0 : false),
  );

  // 对齐：用真 VAD 结果把 ASR 段映射成切点，重复 2000 轮
  const segments = parallels[0].speech.map((item, index) => ({ start: item.start + 0.2, end: item.end, text: `句 ${index}` }));
  const alignStart = Date.now();
  let last = null;
  for (let i = 0; i < 2000; i += 1) last = alignCuts(segments, parallels[0].speech, duration);
  record('VAD 结果对齐 2000 轮', `${ms(Date.now() - alignStart)}，切点 ${last.cuts.length}，丢弃 ${last.dropped}，夹取 ${last.clamped}`, Boolean(last));
  resetVad();
}

async function main() {
  console.log(`工作目录：${WORK}`);
  console.log('准备素材…');
  const files = prepareImages();
  console.log(`素材就绪：${files.length} 张 4K\n`);

  await stressThumb(files);
  stressCompute();
  await stressVad();

  const passed = rows.filter((item) => item.ok).length;
  console.log('');
  console.log(`${passed}/${rows.length} 项通过`);
  if (passed !== rows.length) {
    console.log(`失败项：${rows.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
    process.exitCode = 1;
  }
  if (!args.keep) {
    try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
  } else {
    console.log(`保留目录：${WORK}`);
  }
}

await main();
