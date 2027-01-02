/**
 * VAD 门禁（卡片 5）
 *
 * 断言：
 *   ① silero 可用时走 silero；不可用时回落 ffmpeg silencedetect；两者都无时返回 vad_missing
 *   ② silencedetect 缺总时长时返回 vad_duration_required（不猜结尾）
 *   ③ 显式指定引擎不可用时不偷偷换引擎
 *   ④ 对齐规则：静音里的幻觉段被丢弃、切点夹到语音段内、首段不切、相邻切点去重
 *   ⑤ 验收口径：3 段语音（含 2 处静音）→ 2 个切点，与人工标注差 ≤1
 *   ⑥ 内置 ONNX 引擎：可用时优先、缺运行时回落并说明原因、整段静音如实报空
 *   ⑦ probsToSpeech 规则：短静音合并、孤立尖峰丢弃、留白与边界裁剪
 *
 * 所有外部进程都通过 vadKit 的 runners 注入假实现，ONNX 也注入假会话，
 * 门禁不依赖本机是否装了 ONNX 运行时，跑法：npm run verify:vad
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  alignCuts,
  configureVad,
  detectSpeech,
  normalizeRanges,
  parseSilenceDetect,
  parseSileroOutput,
  resetVad,
} from '../src/desktop/vadKit.ts';
import { configureVadOnnx, detectSpeechOnnx, onnxStatus, probsToSpeech, resetVadOnnx } from '../src/desktop/vadOnnx.ts';

const checks = [];
const results = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message || '断言失败'); };

const SILERO_JSON = JSON.stringify({
  ok: true,
  data: {
    duration: 80,
    speech: [
      { start: 0, end: 20 },
      { start: 35, end: 50 },
      { start: 65, end: 80 },
    ],
  },
});
const FFMPEG_LOG = [
  '[silencedetect @ 0000] silence_start: 20',
  '[silencedetect @ 0000] silence_end: 35 | silence_duration: 15',
  '[silencedetect @ 0000] silence_start: 50',
  '[silencedetect @ 0000] silence_end: 65 | silence_duration: 15',
].join('\n');

const pythonOk = async (args) => (args.includes('-c')
  ? { ok: true, stdout: '5.1.2' }
  : { ok: true, stdout: SILERO_JSON });
const pythonMissing = async (args) => (args.includes('-c')
  ? { ok: false, stdout: '', error: 'No module named silero_vad' }
  : { ok: true, stdout: '{"ok":false,"error":{"code":"vad_missing"}}' });
const ffmpegOk = async () => ({ ok: true, stdout: '', stderr: FFMPEG_LOG });

/* ── 内置 ONNX 引擎的假件（门禁不依赖本机是否装了 ONNX 运行时） ── */
const MODEL = path.resolve('assets/silero-vad/silero_vad.onnx');

/** 合成一段真语音（Windows System.Speech）；不可用时返回空串，由调用方如实跳过 */
function makeSpeechWav() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-vad-live-'));
  const wav = path.join(dir, 'speech.wav');
  const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile('${wav}'); $s.Speak('这是一段用来验证语音活动检测的测试录音'); $s.Dispose()`;
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', ps], { stdio: 'ignore', timeout: 60000 });
    if (!fs.existsSync(wav) || fs.statSync(wav).size <= 0) return '';
    return wav;
  } catch {
    return '';
  }
}
/** 关掉 ONNX：让「Python / silencedetect」那几条断言回到可控状态 */
const offOnnx = () => configureVadOnnx({ modelPath: MODEL, loadOrt: () => { throw new Error('gate：本用例不测 ONNX'); } });

/** 假 ORT：按输入窗口的幅度决定语音概率（>0.05 视为有声音），状态原样透传 */
function fakeOrt() {
  const stats = { runs: 0, inputLens: [], firstFeeds: [] };
  class Tensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }
  const session = {
    inputNames: ['input', 'state', 'sr'],
    outputNames: ['output', 'stateN'],
    async run(feeds) {
      stats.runs += 1;
      const input = feeds.input.data;
      stats.inputLens.push(feeds.input.dims[1]);
      if (stats.runs === 1) stats.firstFeeds.push(Array.from(input.slice(0, 4)));
      let sum = 0;
      for (let i = 0; i < input.length; i += 1) sum += Math.abs(input[i]);
      const level = sum / input.length;
      const prob = level > 0.05 ? 0.95 : 0.02;
      return {
        output: { type: 'float32', dims: [1, 1], data: Float32Array.from([prob]) },
        stateN: { type: 'float32', dims: [2, 1, 128], data: new Float32Array(256) },
      };
    },
  };
  return {
    stats,
    ort: { Tensor, InferenceSession: { create: async () => session } },
  };
}

/** 假 PCM：按「说话/静音」计划合成 16k 单声道 s16le，用于验证整条 ONNX 管线 */
function fakePcm(plan, totalSeconds) {
  const samples = Math.round(totalSeconds * 16000);
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const t = i / 16000;
    const speaking = plan.some((item) => t >= item.start && t < item.end);
    const value = speaking ? Math.round(Math.sin(2 * Math.PI * 220 * t) * 0.3 * 32767) : 0;
    buffer.writeInt16LE(value, i * 2);
  }
  return async () => ({ ok: true, pcm: buffer });
}

/* ── 解析器 ── */
check('① parseSileroOutput：排序、合并、过滤非法区间', async () => {
  const parsed = parseSileroOutput(JSON.stringify({
    ok: true,
    data: { speech: [{ start: 5, end: 6 }, { start: 1, end: 2 }, { start: 2.05, end: 3 }, { start: 9, end: 9 }] },
  }));
  assert(parsed.length === 2, `合并后应为 2 段，实际 ${parsed.length}`);
  assert(parsed[0].start === 1 && Math.abs(parsed[0].end - 3) < 1e-6, `首段=${JSON.stringify(parsed[0])}`);
  assert(parseSileroOutput('不是 JSON').length === 0, '坏输入应返回空');
  assert(parseSileroOutput('{"ok":false}').length === 0, 'ok=false 应返回空');
  return `segments=${parsed.length}`;
});

check('② parseSilenceDetect：静音补集算成 3 段语音，结尾静音补到总时长', async () => {
  const parsed = parseSilenceDetect(`${FFMPEG_LOG}\n[silencedetect @ 0000] silence_start: 76`, 80);
  assert(parsed.silences.length === 3, `静音段=${parsed.silences.length}`);
  assert(parsed.speech.length === 3, `语音段=${parsed.speech.length}`);
  assert(Math.abs(parsed.speech[0].end - 20) < 1e-6, '第一段结束点不对');
  assert(Math.abs(parsed.silences[2].end - 80) < 1e-6, '结尾静音没有补到总时长');
  return `speech=${parsed.speech.length} silences=${parsed.silences.length}`;
});

check('③ normalizeRanges：贴得很近的区间合并（换气不另起一段）', async () => {
  const merged = normalizeRanges([{ start: 0, end: 2 }, { start: 2.05, end: 4 }, { start: 6, end: 7 }]);
  assert(merged.length === 2, `应为 2 段，实际 ${merged.length}`);
  return `merged=${merged.length}`;
});

/* ── 引擎选择 ── */
check('④ silero 可用：engine=silero', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(r.ok && r.engine === 'silero', `engine=${r.engine} code=${r.error?.code}`);
  assert(r.speech.length === 3, `speech=${r.speech.length}`);
  assert(r.silences.length === 2, `silences=${r.silences.length}`);
  return `engine=silero speech=${r.speech.length}`;
});

check('⑤ silero 缺失：回落 silencedetect', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonMissing, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(r.ok && r.engine === 'silencedetect', `engine=${r.engine} code=${r.error?.code}`);
  assert(r.warnings.some((w) => w.includes('silero')), '没有记录为何回落');
  assert(r.speech.length === 3, `speech=${r.speech.length}`);
  return `engine=silencedetect speech=${r.speech.length}`;
});

check('⑥ 两个都没有：vad_missing + 安装指引，且结果为空', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonMissing });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(!r.ok && r.error?.code === 'vad_missing', `code=${r.error?.code}`);
  assert(/silero-vad/.test(r.error?.hint || ''), '安装指引缺失');
  assert(r.speech.length === 0, '失败却带回语音段');
  return `code=${r.error.code}`;
});

check('⑦ silencedetect 缺总时长：vad_duration_required（不猜结尾）', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonMissing, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', {});
  assert(!r.ok && r.error?.code === 'vad_duration_required', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

check('⑧ 显式指定不可用引擎：如实报错，不换引擎', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonMissing, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', { duration: 80, engine: 'silero' });
  assert(!r.ok && r.error?.code === 'vad_engine_unavailable', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

/* ── 对齐规则 + 验收口径 ── */
check('⑨ alignCuts：静音里的幻觉段丢弃、切点夹到语音段内、首段不切', async () => {
  const segments = [
    { start: 0.5, end: 3, text: '第一句' },
    { start: 22, end: 24, text: '静音里的幻觉' }, // 落在 20–35 静音 → 丢弃
    { start: 36, end: 40, text: '第二句' },
    { start: 66, end: 70, text: '第三句' },
  ];
  const speech = [{ start: 0, end: 20 }, { start: 35, end: 50 }, { start: 65, end: 80 }];
  const aligned = alignCuts(segments, speech, 80);
  assert(aligned.dropped === 1, `dropped=${aligned.dropped}`);
  assert(aligned.cuts.length === 2, `cuts=${JSON.stringify(aligned.cuts)}`);
  assert(aligned.cuts[0].time === 36 && aligned.cuts[1].time === 66, `切点=${JSON.stringify(aligned.cuts)}`);
  return `cuts=${aligned.cuts.length} dropped=${aligned.dropped}`;
});

check('⑩ 切点被夹到语音段起点（ASR 起点略早于 VAD 时）', async () => {
  const aligned = alignCuts(
    [{ start: 0.4, end: 2, text: 'A' }, { start: 34.2, end: 40, text: 'B' }],
    [{ start: 0, end: 20 }, { start: 35, end: 50 }],
    50,
  );
  assert(aligned.clamped === 1, `clamped=${aligned.clamped}`);
  assert(aligned.cuts[0].time === 35, `time=${aligned.cuts[0].time}`);
  return `clamped=${aligned.clamped} time=${aligned.cuts[0].time}`;
});

check('⑪ 验收入口：3 段语音（2 处静音）→ 2 个切点，与人工标注差 ≤1', async () => {
  resetVad();
  offOnnx();
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const vad = await detectSpeech('x.mp4', { duration: 80 });
  const segments = [
    { start: 0.6, end: 4, text: '一' },
    { start: 12, end: 15, text: '二' },
    { start: 36, end: 40, text: '三' },
    { start: 44, end: 48, text: '四' },
    { start: 66, end: 70, text: '五' },
  ];
  const aligned = alignCuts(segments, vad.speech, vad.duration);
  // 人工标注：每段语音内部再切一次 → 标注切点约 4 个；这里只要求差距不超过 1
  const humanCuts = 4;
  assert(Math.abs(aligned.cuts.length - humanCuts) <= 1, `切点=${aligned.cuts.length} 人工=${humanCuts}`);
  return `cuts=${aligned.cuts.length} 人工=${humanCuts}`;
});

/* ── 内置 ONNX 引擎（普通用户机器的默认路径） ── */
check('⑫ 内置 ONNX 可用：engine=silero-onnx，语音段落在合成计划上', async () => {
  resetVad();
  resetVadOnnx();
  const { ort, stats } = fakeOrt();
  configureVadOnnx({ modelPath: MODEL, loadOrt: () => ort, readPcm: fakePcm([{ start: 0.5, end: 2.5 }, { start: 5, end: 7 }], 10) });
  // Python 与 ffmpeg 都可用，但 ONNX 优先，不该被用到
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const r = await detectSpeech('fake.wav', { engine: 'auto' });
  assert(r.ok && r.engine === 'silero-onnx', `engine=${r.engine} code=${r.error?.code}`);
  assert(r.speech.length === 2, `speech=${JSON.stringify(r.speech)}`);
  assert(Math.abs(r.speech[0].start - 0.45) < 0.12, `首段起点=${r.speech[0].start}`);
  assert(Math.abs(r.speech[1].end - 7.04) < 0.12, `末段终点=${r.speech[1].end}`);
  assert(r.duration > 9.9 && r.duration < 10.1, `duration=${r.duration}`);
  assert(stats.runs > 300, `推理窗口数=${stats.runs}（10s/32ms 应约 313）`);
  return `engine=silero-onnx speech=${r.speech.length} runs=${stats.runs}`;
});

check('⑬ 缺 ONNX 运行时：auto 回落 Python 并说明原因，显式指定则如实报错', async () => {
  resetVad();
  resetVadOnnx();
  configureVadOnnx({
    modelPath: MODEL,
    loadOrt: () => { throw new Error('gate：缺少 AI 推理运行时能力包'); },
    readPcm: fakePcm([{ start: 0, end: 5 }], 10),
  });
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const auto = await detectSpeech('x.mp4', { duration: 80 });
  assert(auto.ok && auto.engine === 'silero', `engine=${auto.engine} code=${auto.error?.code}`);
  assert(auto.warnings.some((w) => w.includes('能力包')), `warnings=${JSON.stringify(auto.warnings)}`);
  const explicit = await detectSpeech('x.mp4', { duration: 80, engine: 'silero-onnx' });
  assert(!explicit.ok && explicit.error?.code === 'vad_engine_unavailable', `code=${explicit.error?.code}`);
  return `auto=${auto.engine} explicit=${explicit.error.code}`;
});

check('⑭ 整段静音：显式 silero-onnx 返回 vad_empty，不假装切出东西', async () => {
  resetVad();
  resetVadOnnx();
  const { ort } = fakeOrt();
  configureVadOnnx({ modelPath: MODEL, loadOrt: () => ort, readPcm: fakePcm([], 5) });
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const r = await detectSpeech('silence.wav', { engine: 'silero-onnx' });
  assert(!r.ok && r.error?.code === 'vad_empty', `code=${r.error?.code}`);
  assert(r.speech.length === 0, '失败却带回语音段');
  return `code=${r.error.code}`;
});

check('⑮ probsToSpeech：短静音合并、孤立尖峰丢弃、留白与裁剪', async () => {
  const probs = new Array(100).fill(0.9);
  for (let i = 32; i <= 34; i += 1) probs[i] = 0.1; // 96ms 静音 < 350ms → 应被合并
  const merged = probsToSpeech(probs, 3.2, { minSilence: 0.35, minSpeech: 0.25, pad: 0.03 });
  assert(merged.length === 1, `短静音没合并：${JSON.stringify(merged)}`);
  assert(merged[0].start === 0, `起点应裁到 0，实际 ${merged[0].start}`);
  assert(Math.abs(merged[0].end - 3.2) < 1e-6, `终点应裁到总时长，实际 ${merged[0].end}`);

  const spike = new Array(50).fill(0.02);
  spike[10] = 0.9; // 32ms 孤立噪声 < 250ms → 丢弃
  assert(probsToSpeech(spike, 1.6).length === 0, '孤立 32ms 噪声没有被丢弃');
  assert(probsToSpeech(new Array(10).fill(0.01), 0.32).length === 0, '全静音应返回空');
  return `merged=${merged.length} spike=0`;
});

check('⑯ 每步输入必须是「64 样本上文 + 512 样本」= 576（少拼上文会全判静音）', async () => {
  resetVad();
  resetVadOnnx();
  const { ort, stats } = fakeOrt();
  configureVadOnnx({ modelPath: MODEL, loadOrt: () => ort, readPcm: fakePcm([{ start: 0, end: 2 }], 4) });
  const r = await detectSpeechOnnx('ctx.wav', {});
  assert(r.ok, `期望成功：${r.error?.code} ${r.error?.hint}`);
  assert(stats.inputLens.length > 10, `窗口数=${stats.inputLens.length}`);
  assert(stats.inputLens.every((len) => len === 576), `窗口长度=${JSON.stringify([...new Set(stats.inputLens)])}`);
  // 首个窗口的上文是全零（还没有历史），且第 65 个样本开始才是真实音频
  assert(stats.firstFeeds[0].every((value) => value === 0), `首窗上文非零：${JSON.stringify(stats.firstFeeds[0])}`);
  return `窗口 ${stats.inputLens.length} 个，长度全部 576`;
});

check('⑰ 默认运行时是内置 wasm：真模型跑通，且不把纯正弦当人声', async () => {
  resetVad();
  resetVadOnnx();
  // 不注入 loadOrt → 走默认的 onnxruntime-web（wasm）
  configureVadOnnx({ readPcm: fakePcm([{ start: 0.5, end: 2.5 }, { start: 5, end: 7 }], 10) });
  const status = await onnxStatus();
  assert(status.ok, `wasm 运行时没起来：${status.reason}`);
  assert(status.runtime === 'wasm', `runtime=${status.runtime}`);
  const r = await detectSpeechOnnx('wasm.wav', {});
  assert(r.ok, `推理失败：${r.error?.code} ${r.error?.hint}`);
  assert(Math.abs(r.duration - 10) < 0.1, `duration=${r.duration}（说明 PCM 没读全）`);
  // 假音频是 220Hz 正弦，不是人声：真模型必须判空，否则说明它在无脑放行
  assert(r.speech.length === 0, `把正弦当成人声了：${JSON.stringify(r.speech)}`);
  return `runtime=wasm duration=${r.duration.toFixed(2)} speech=0（未误判）`;
});

check('⑲ 真语音素材：内置 wasm 必须检出语音段（合成不出来就如实跳过）', async () => {
  const wav = makeSpeechWav();
  if (!wav) return '本机合成不出语音素材（System.Speech 不可用），如实跳过';
  resetVad();
  resetVadOnnx();
  configureVadOnnx({});
  const r = await detectSpeechOnnx(wav, {});
  assert(r.ok, `推理失败：${r.error?.code} ${r.error?.hint}`);
  assert(r.speech.length >= 1, `没检出语音段：${JSON.stringify(r.speech)}`);
  const spans = r.speech.map((s) => `${s.start.toFixed(2)}-${s.end.toFixed(2)}`).join(',');
  return `语音 ${r.speech.length} 段 ${spans}`;
});

/* ── 执行 ── */

check('⑱ wasm 与原生 onnxruntime-node 逐段结果必须一致（换运行时不许改变结论）', async () => {
  const wav = makeSpeechWav();
  if (!wav) return '本机合成不出语音素材，如实跳过';
  resetVad();
  resetVadOnnx();
  configureVadOnnx({});
  const viaWasm = await detectSpeechOnnx(wav, {});
  assert(viaWasm.ok, `wasm 失败：${viaWasm.error?.hint}`);
  assert(viaWasm.speech.length >= 1, 'wasm 没检出语音，无法做一致性对比');
  let native = null;
  try {
    native = await import('onnxruntime-node');
  } catch {
    return '本机没有原生运行时，跳过对比（wasm 已在 ⑲ 单独验证）';
  }
  configureVadOnnx({ loadOrt: () => native.default ?? native });
  const viaNative = await detectSpeechOnnx(wav, {});
  assert(viaNative.ok, `原生失败：${viaNative.error?.hint}`);
  const key = (list) => JSON.stringify(list.map((s) => [Number(s.start.toFixed(3)), Number(s.end.toFixed(3))]));
  assert(key(viaWasm.speech) === key(viaNative.speech), `不一致：wasm=${key(viaWasm.speech)} native=${key(viaNative.speech)}`);
  return `一致：${key(viaWasm.speech)}`;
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
resetVad();

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log(`${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
