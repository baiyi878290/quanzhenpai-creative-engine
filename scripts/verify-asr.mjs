/**
 * 统一 ASR 门禁（卡片 2）
 *
 * 断言三条路径必须都成立：
 *   ① 只装了 faster-whisper（asr 能力包）→ 用它
 *   ② 只有 whisper.cpp（无 Python）→ 回落它
 *   ③ 两个都没有 → 返回可读错误码与安装指引，**不能返回"成功但空结果"**
 * 另外断言：显式指定引擎时不偷偷换引擎、跑通但没识别出内容时如实报错。
 *
 * 所有外部进程都通过 asrKit 的 runners 注入假实现，因此本门禁不需要装 Python、模型或 whisper。
 * 跑法：npm run verify:asr
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureAsr, cuesFromWhisperJson, detectAsr, parseSrt, resetAsr, transcribe } from '../src/desktop/asrKit.ts';

const checks = [];
const check = (name, fn) => checks.push({ name, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message || '断言失败'); };
const results = [];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-asr-gate-'));
const input = path.join(tmp, 'clip.mp4');
fs.writeFileSync(input, 'fake-media');
const NO_WHISPER = { bin: null, model: null };
const FAKE_CPP = { bin: 'C:/fake/whisper-cli.exe', model: 'C:/fake/ggml-base.bin' };

const SRT = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  '第一句台词',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,250',
  '第二句台词',
  '',
].join('\n');

/** faster-whisper 成功：写出 SRT 并返回 ok */
const okFaster = async (src, outSrt) => {
  fs.writeFileSync(outSrt, SRT, 'utf8');
  return { ok: true, logs: ['asr.py 正常结束'] };
};
/** faster-whisper 失败（模型缺失 / Python 报错） */
const badFaster = async () => ({ ok: false, logs: ['No module named faster_whisper'] });

/** whisper.cpp：抽音轨成功 + 产出 JSON */
const cppHappy = (json) => ({
  extractAudio: async (_src, wav) => { fs.writeFileSync(wav, 'RIFF'); return { ok: true, logs: ['ffmpeg 抽轨完成'] }; },
  runProc: async (_bin, args) => {
    const at = args.indexOf('-of');
    const base = args[at + 1];
    fs.writeFileSync(`${base}.json`, JSON.stringify(json), 'utf8');
    return { ok: true, logs: ['whisper-cli 完成'] };
  },
});

const CPP_JSON = {
  transcription: [
    { offsets: { from: 0, to: 2500 }, text: '第一句台词' },
    { offsets: { from: 2500, to: 5000 }, text: '第二句台词' },
  ],
};

/* ── ① 只有 faster-whisper ── */
check('① 仅 faster-whisper：走它、解析出 2 条、无回落告警', async () => {
  resetAsr();
  configureAsr({ modelDir: () => 'C:/fake/faster-whisper-small', fasterWhisper: okFaster, whisper: () => NO_WHISPER });
  const r = await transcribe(input, { engine: 'auto' });
  assert(r.ok, `期望成功，实际 ${r.error?.code} ${r.error?.hint}`);
  assert(r.engine === 'faster-whisper', `引擎=${r.engine}`);
  assert(r.cues.length === 2, `cues=${r.cues.length}`);
  assert(Math.abs(r.cues[0].start - 1) < 0.001 && Math.abs(r.cues[0].end - 3.5) < 0.001, '时间码解析错');
  assert(r.warnings.length === 0, `不该有告警：${r.warnings.join('|')}`);
  return `engine=${r.engine} cues=${r.cues.length}`;
});

/* ── ② 只有 whisper.cpp ── */
check('② 仅 whisper.cpp：自动回落并用毫秒 offsets 还原时间轴', async () => {
  resetAsr();
  configureAsr({ modelDir: () => '', whisper: () => FAKE_CPP, ...cppHappy(CPP_JSON) });
  const r = await transcribe(input, { engine: 'auto' });
  assert(r.ok, `期望成功，实际 ${r.error?.code}`);
  assert(r.engine === 'whisper.cpp', `引擎=${r.engine}`);
  assert(r.cues.length === 2, `cues=${r.cues.length}`);
  assert(Math.abs(r.cues[1].start - 2.5) < 0.001, 'offsets 毫秒未换算成秒');
  assert(r.warnings.some((w) => w.includes('faster-whisper')), '未记录为何回落到 whisper.cpp');
  return `engine=${r.engine} cues=${r.cues.length} 告警=${r.warnings.length}`;
});

/* ── ③ 两个都没有 ── */
check('③ 两者皆无：返回 asr_missing + 安装指引，且结果为空（不静默成功）', async () => {
  resetAsr();
  configureAsr({ modelDir: () => '', whisper: () => NO_WHISPER });
  const r = await transcribe(input, { engine: 'auto' });
  assert(!r.ok, '两者都没有却返回成功');
  assert(r.error?.code === 'asr_missing', `code=${r.error?.code}`);
  assert(/whisper-cli/.test(r.error?.hint || ''), '安装指引里缺少 whisper-cli 说明');
  assert(r.cues.length === 0, '失败却带回字幕');
  return `code=${r.error.code}`;
});

/* ── 引擎选择的边界 ── */
check('④ faster-whisper 执行失败时回落 whisper.cpp，并保留失败原因', async () => {
  resetAsr();
  configureAsr({ modelDir: () => 'C:/fake/model', fasterWhisper: badFaster, whisper: () => FAKE_CPP, ...cppHappy(CPP_JSON) });
  const r = await transcribe(input, { engine: 'auto' });
  assert(r.ok && r.engine === 'whisper.cpp', `引擎=${r.engine}`);
  assert(r.warnings.some((w) => w.includes('faster-whisper 执行失败')), `告警=${r.warnings.join('|')}`);
  return '已回落且记录原因';
});

check('⑤ 显式指定未安装的引擎：如实报错，不偷偷换引擎', async () => {
  resetAsr();
  configureAsr({ modelDir: () => 'C:/fake/model', fasterWhisper: okFaster, whisper: () => NO_WHISPER });
  const r = await transcribe(input, { engine: 'whisper.cpp' });
  assert(!r.ok, '显式指定不可用引擎却成功');
  assert(r.error?.code === 'asr_engine_unavailable', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

check('⑥ 跑通但没识别出内容：返回 asr_empty，而不是空字幕的成功', async () => {
  resetAsr();
  configureAsr({
    modelDir: () => 'C:/fake/model',
    fasterWhisper: async (_src, outSrt) => { fs.writeFileSync(outSrt, '', 'utf8'); return { ok: true, logs: [] }; },
    whisper: () => NO_WHISPER,
  });
  const r = await transcribe(input, { engine: 'faster-whisper' });
  assert(!r.ok, '空结果被当成成功');
  assert(r.error?.code === 'asr_empty', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

check('⑦ 输入文件不存在：直接报 asr_input_missing', async () => {
  resetAsr();
  configureAsr({ modelDir: () => 'C:/fake/model', fasterWhisper: okFaster, whisper: () => NO_WHISPER });
  const r = await transcribe(path.join(tmp, '不存在.mp4'), { engine: 'auto' });
  assert(!r.ok && r.error?.code === 'asr_input_missing', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

/* ── 解析器容错 ── */
check('⑧ SRT 解析：兼容点号毫秒与空块', async () => {
  const cues = parseSrt('1\r\n00:00:00.500 --> 00:00:02.000\r\n甲\r\n\r\n\r\n2\r\n00:00:02,000 --> 00:00:04,000\r\n乙\r\n');
  assert(cues.length === 2, `cues=${cues.length}`);
  assert(Math.abs(cues[0].start - 0.5) < 0.001, '点号毫秒没解析对');
  return `cues=${cues.length}`;
});

check('⑨ whisper JSON 解析：offsets(毫秒) 与 segments(秒) 都能读', async () => {
  const a = cuesFromWhisperJson(JSON.stringify(CPP_JSON));
  const b = cuesFromWhisperJson(JSON.stringify({ segments: [{ start: 1, end: 2, text: '甲' }] }));
  assert(a.length === 2 && Math.abs(a[0].end - 2.5) < 0.001, 'offsets 解析错');
  assert(b.length === 1 && Math.abs(b[0].end - 2) < 0.001, 'segments 解析错');
  assert(cuesFromWhisperJson('不是 JSON').length === 0, '坏 JSON 应返回空数组');
  return '两种格式都通过';
});

check('⑩ detectAsr 优先级：faster-whisper 可用时优先它', async () => {
  resetAsr();
  configureAsr({ modelDir: () => 'C:/fake/model', fasterWhisper: okFaster, whisper: () => FAKE_CPP });
  assert(detectAsr().preferred === 'faster-whisper', '优先级不对');
  resetAsr();
  configureAsr({ modelDir: () => '', whisper: () => FAKE_CPP });
  assert(detectAsr().preferred === 'whisper.cpp', '无 faster-whisper 时应回落到 whisper.cpp');
  resetAsr();
  configureAsr({ modelDir: () => '', whisper: () => NO_WHISPER });
  assert(detectAsr().preferred === null, '都没有时应为 null');
  return '三态正确';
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
resetAsr();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录 */ }

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log(`${passed}/${results.length} 通过`);
if (passed !== results.length) {
  console.log(`失败项：${results.filter((item) => !item.ok).map((item) => item.name).join(' / ')}`);
  process.exitCode = 1;
}
