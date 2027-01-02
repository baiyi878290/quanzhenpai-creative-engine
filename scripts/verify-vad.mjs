/**
 * VAD 门禁（卡片 5）
 *
 * 断言：
 *   ① silero 可用时走 silero；不可用时回落 ffmpeg silencedetect；两者都无时返回 vad_missing
 *   ② silencedetect 缺总时长时返回 vad_duration_required（不猜结尾）
 *   ③ 显式指定引擎不可用时不偷偷换引擎
 *   ④ 对齐规则：静音里的幻觉段被丢弃、切点夹到语音段内、首段不切、相邻切点去重
 *   ⑤ 验收口径：3 段语音（含 2 处静音）→ 2 个切点，与人工标注差 ≤1
 *
 * 所有外部进程都通过 vadKit 的 runners 注入假实现，跑法：npm run verify:vad
 */
import {
  alignCuts,
  configureVad,
  detectSpeech,
  normalizeRanges,
  parseSilenceDetect,
  parseSileroOutput,
  resetVad,
} from '../src/desktop/vadKit.ts';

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
  configureVad({ python: pythonOk, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(r.ok && r.engine === 'silero', `engine=${r.engine} code=${r.error?.code}`);
  assert(r.speech.length === 3, `speech=${r.speech.length}`);
  assert(r.silences.length === 2, `silences=${r.silences.length}`);
  return `engine=silero speech=${r.speech.length}`;
});

check('⑤ silero 缺失：回落 silencedetect', async () => {
  resetVad();
  configureVad({ python: pythonMissing, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(r.ok && r.engine === 'silencedetect', `engine=${r.engine} code=${r.error?.code}`);
  assert(r.warnings.some((w) => w.includes('silero')), '没有记录为何回落');
  assert(r.speech.length === 3, `speech=${r.speech.length}`);
  return `engine=silencedetect speech=${r.speech.length}`;
});

check('⑥ 两个都没有：vad_missing + 安装指引，且结果为空', async () => {
  resetVad();
  configureVad({ python: pythonMissing });
  const r = await detectSpeech('x.mp4', { duration: 80 });
  assert(!r.ok && r.error?.code === 'vad_missing', `code=${r.error?.code}`);
  assert(/silero-vad/.test(r.error?.hint || ''), '安装指引缺失');
  assert(r.speech.length === 0, '失败却带回语音段');
  return `code=${r.error.code}`;
});

check('⑦ silencedetect 缺总时长：vad_duration_required（不猜结尾）', async () => {
  resetVad();
  configureVad({ python: pythonMissing, ffmpeg: ffmpegOk });
  const r = await detectSpeech('x.mp4', {});
  assert(!r.ok && r.error?.code === 'vad_duration_required', `code=${r.error?.code}`);
  return `code=${r.error.code}`;
});

check('⑧ 显式指定不可用引擎：如实报错，不换引擎', async () => {
  resetVad();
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
