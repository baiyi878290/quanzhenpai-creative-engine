/**
 * 语音活动检测（VAD）——卡片 5 / 2027-01-02 增补内置 ONNX 引擎
 *
 * 为什么需要它：现有「智能切分」直接拿 ASR 的每句起点当切点。
 * 实测痛点有两个：① Whisper 在长静音里会凭空"听出"一句（幻觉），切点落进静音；
 * ② 换气/停顿极短时切点会挤在一起，人工还得手动拖。
 * VAD 负责给出"真正有人在说话"的区间，ASR 结果按这个区间对齐：
 * 落在静音里的段直接丢掉，切点夹到所属语音段内。
 *
 * 三个引擎（都不引入 npm 依赖）：
 *   ① silero-onnx（MIT）：内置 silero_vad.onnx + 项目已有的 ONNX Runtime，
 *      普通用户机器也能用（运行时由能力包提供，缺失时如实说明）
 *   ② silero（Python）：开发机常见路径，需要 pip 装 silero-vad + torch
 *   ③ silencedetect（ffmpeg 内置滤镜）：零依赖兜底，只看能量不看语音
 *
 * 本模块不依赖 Electron，所有外部进程通过 runners 注入，门禁可注入假执行器。
 */
import { detectSpeechOnnx, onnxStatus } from './vadOnnx.js';

export type VadEngine = 'auto' | 'silero-onnx' | 'silero' | 'silencedetect';

export interface SpeechRange {
  start: number;
  end: number;
}

export interface VadRun {
  ok: boolean;
  stdout: string;
  stderr?: string;
  error?: string;
}

export interface VadRunners {
  /** 跑 Python 脚本：args 直接交给解释器（与 asrKit 同约定） */
  python?: (args: string[], timeoutMs: number) => Promise<VadRun>;
  /** 跑 ffmpeg 并收集 stderr（silencedetect 的日志在 stderr 里） */
  ffmpeg?: (args: string[], timeoutMs: number) => Promise<VadRun>;
  /** silero 是否可用（未注入时按 Python 探测结果判断） */
}

let runners: VadRunners = {};
let sileroProbe: { ok: boolean; version: string; reason: string } | null = null;

export function configureVad(next: VadRunners): void {
  runners = { ...runners, ...next };
  sileroProbe = null;
}

export function resetVad(): void {
  runners = {};
  sileroProbe = null;
}

export const VAD_MISSING_HINT = [
  '没有可用的语音活动检测引擎：',
  '① 内置 silero 模型需要「AI 推理运行时」能力包（设置 → 存储与能力包，约 294MB）；',
  '② 开发机也可以 pip install silero-vad torch 走 Python 版；',
  '③ 两者都没有时可用内置 ffmpeg silencedetect 兜底（只看音量、不看语音特征）。',
].join('');

const SCRIPT_NAME = 'vad.py';

async function detectSilero(): Promise<{ ok: boolean; version: string; reason: string }> {
  if (sileroProbe) return sileroProbe;
  if (!runners.python) {
    sileroProbe = { ok: false, version: '', reason: '主进程没有接入 Python 执行器' };
    return sileroProbe;
  }
  const res = await runners.python(['-c', 'import silero_vad, onnxruntime; print(getattr(silero_vad, "__version__", "ok"))'], 20_000);
  const version = res.ok ? String(res.stdout).trim().split('\n').pop() || 'ok' : '';
  sileroProbe = res.ok
    ? { ok: true, version, reason: `silero-vad ${version} 可用` }
    : { ok: false, version: '', reason: res.error || '未安装 silero-vad / onnxruntime' };
  return sileroProbe;
}

export interface VadStatus {
  /** 内置 ONNX 引擎（普通用户优先走这条，不需要 Python） */
  sileroOnnx: { ok: boolean; reason: string };
  silero: { ok: boolean; version: string; reason: string };
  ffmpegSilence: boolean;
  preferred: 'silero-onnx' | 'silero' | 'silencedetect' | null;
}

export async function detectVad(): Promise<VadStatus> {
  const onnx = await onnxStatus();
  const silero = await detectSilero();
  const ffmpegSilence = typeof runners.ffmpeg === 'function';
  return {
    sileroOnnx: { ok: onnx.ok, reason: onnx.reason },
    silero,
    ffmpegSilence,
    preferred: onnx.ok ? 'silero-onnx' : silero.ok ? 'silero' : ffmpegSilence ? 'silencedetect' : null,
  };
}

/** 解析 vad.py 的输出：speech 区间（秒），顺带做排序与相邻合并 */
export function parseSileroOutput(raw: string): SpeechRange[] {
  let json: any;
  try {
    json = JSON.parse(String(raw || '').trim() || '{}');
  } catch {
    return [];
  }
  if (!json.ok) return [];
  const list = Array.isArray(json.data?.speech) ? json.data.speech : [];
  return normalizeRanges(
    list
      .map((item: any) => ({ start: Number(item?.start), end: Number(item?.end) }))
      .filter((item: SpeechRange) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start),
  );
}

/**
 * 解析 ffmpeg silencedetect 的输出（stderr 文本），把静音补集算成语音区间。
 * 需要总时长：没有时长时只能用最后一段静音结束点当上界，并如实标注不完整。
 */
export function parseSilenceDetect(text: string, duration: number): { speech: SpeechRange[]; silences: SpeechRange[] } {
  const silences: SpeechRange[] = [];
  let open: number | null = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const startHit = /silence_start:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (startHit) {
      open = Math.max(0, Number(startHit[1]));
      continue;
    }
    const endHit = /silence_end:\s*(-?\d+(?:\.\d+)?)/.exec(line);
    if (endHit && open !== null) {
      const end = Number(endHit[1]);
      if (end > open) silences.push({ start: open, end });
      open = null;
    }
  }
  // 结尾仍在静音里：补到总时长
  if (open !== null && duration > open) silences.push({ start: open, end: duration });

  const speech: SpeechRange[] = [];
  let cursor = 0;
  for (const silence of normalizeRanges(silences)) {
    if (silence.start > cursor) speech.push({ start: cursor, end: silence.start });
    cursor = Math.max(cursor, silence.end);
  }
  if (duration > cursor) speech.push({ start: cursor, end: duration });
  return { speech: normalizeRanges(speech), silences: normalizeRanges(silences) };
}

/** 排序 + 合并重叠/贴得很近的区间（阈值 0.08s，避免换气被拆成两段） */
export function normalizeRanges(list: SpeechRange[], gap = 0.08): SpeechRange[] {
  const sorted = [...list].sort((a, b) => a.start - b.start);
  const out: SpeechRange[] = [];
  for (const item of sorted) {
    const last = out[out.length - 1];
    if (last && item.start - last.end <= gap) {
      last.end = Math.max(last.end, item.end);
    } else {
      out.push({ ...item });
    }
  }
  return out;
}

export interface VadResult {
  ok: boolean;
  engine: 'silero-onnx' | 'silero' | 'silencedetect' | '';
  speech: SpeechRange[];
  silences: SpeechRange[];
  duration: number;
  warnings: string[];
  error?: { code: string; hint: string };
}

export interface VadOptions {
  engine?: VadEngine;
  /** 总时长（秒）；不传时 silero 会自己算，silencedetect 需要它才能算最后一段 */
  duration?: number;
  /** 最短静音，默认 0.35s */
  minSilence?: number;
  /** silero 阈值，默认 0.5 */
  threshold?: number;
  timeoutMs?: number;
}

const fail = (code: string, hint: string, extra?: Partial<VadResult>): VadResult => ({
  ok: false,
  engine: '',
  speech: [],
  silences: [],
  duration: extra?.duration ?? 0,
  warnings: extra?.warnings ?? [],
  error: { code, hint },
});

/**
 * 检测语音区间。
 * auto：内置 ONNX → Python silero → silencedetect；显式指定则不偷偷换引擎，不可用就如实报错。
 */
export async function detectSpeech(file: string, options: VadOptions = {}): Promise<VadResult> {
  const want = options.engine ?? 'auto';
  const minSilence = Math.min(5, Math.max(0.1, options.minSilence ?? 0.35));
  const threshold = Math.min(0.95, Math.max(0.05, options.threshold ?? 0.5));
  const timeoutMs = Math.min(600_000, Math.max(30_000, options.timeoutMs ?? 240_000));
  const status = await detectVad();
  const warnings: string[] = [];
  const duration = Number(options.duration) > 0 ? Number(options.duration) : 0;
  const order: Array<'silero-onnx' | 'silero' | 'silencedetect'> = want === 'auto'
    ? ['silero-onnx', 'silero', 'silencedetect']
    : [want];

  for (const engine of order) {
    if (engine === 'silero-onnx') {
      if (!status.sileroOnnx.ok) {
        warnings.push(status.sileroOnnx.reason);
        if (want !== 'auto') return fail('vad_engine_unavailable', status.sileroOnnx.reason, { warnings, duration });
        continue;
      }
      const res = await detectSpeechOnnx(file, { threshold, minSilence, timeoutMs });
      if (!res.ok) {
        warnings.push(res.error?.hint || '内置 silero 推理失败');
        if (want !== 'auto') return fail(res.error?.code || 'vad_failed', res.error?.hint || '内置 silero 推理失败', { warnings, duration });
        continue;
      }
      const speech = normalizeRanges(res.speech);
      if (!speech.length) {
        warnings.push('内置 silero 没有检测到人声');
        if (want !== 'auto') return fail('vad_empty', '整段没有检测到人声', { warnings, duration });
        continue;
      }
      const total = duration || res.duration;
      return { ok: true, engine, speech, silences: complement(speech, total), duration: total, warnings };
    }

    if (engine === 'silero') {
      if (!status.silero.ok || !runners.python) {
        warnings.push(status.silero.reason);
        if (want !== 'auto') return fail('vad_engine_unavailable', status.silero.reason, { warnings, duration });
        continue;
      }
      const script = `${process.cwd()}/scripts/media/${SCRIPT_NAME}`;
      const res = await runners.python(
        [script, '--input', file, '--min-silence', String(minSilence), '--threshold', String(threshold)],
        timeoutMs,
      );
      if (!res.ok) {
        warnings.push(`silero 执行失败：${(res.error || res.stderr || '').slice(-200)}`);
        if (want !== 'auto') return fail('vad_failed', 'silero VAD 执行失败', { warnings, duration });
        continue;
      }
      const speech = parseSileroOutput(res.stdout);
      if (!speech.length) {
        // 可能是整段静音，也可能是脚本报错；两种情况都不能假装"检测成功但空"
        let code = 'vad_empty';
        try {
          const json = JSON.parse(res.stdout.trim());
          if (json?.ok === false) code = json.error?.code || 'vad_failed';
          if (json?.error?.hint) warnings.push(String(json.error.hint));
        } catch {
          // 输出不是 JSON 就按"空结果"处理
        }
        if (want !== 'auto') {
          return fail(code, code === 'vad_empty' ? '整段没有检测到人声' : 'silero VAD 返回失败', { warnings, duration });
        }
        continue;
      }
      const total = duration || Math.max(...speech.map((item) => item.end));
      return { ok: true, engine, speech, silences: complement(speech, total), duration: total, warnings };
    }

    // ffmpeg silencedetect：零依赖兜底
    if (!runners.ffmpeg) {
      warnings.push('ffmpeg 静音检测不可用（主进程未接入）');
      if (want !== 'auto') return fail('vad_engine_unavailable', '主进程没有接入 ffmpeg', { warnings, duration });
      continue;
    }
    const res = await runners.ffmpeg(
      ['-hide_banner', '-i', file, '-af', `silencedetect=noise=-35dB:d=${minSilence}`, '-f', 'null', '-'],
      timeoutMs,
    );
    // ffmpeg 把滤镜日志写到 stderr；退出码非 0 但含 silence_start 时仍可用（有些封装会返回 1）
    const text = `${res.stderr || ''}\n${res.stdout || ''}`;
    if (!/silence_start|silence_end/.test(text)) {
      warnings.push('silencedetect 没有输出静音信息（可能整段都在说话，或音频不可读）');
      if (want !== 'auto') return fail('vad_failed', 'ffmpeg 没有输出静音区间', { warnings, duration });
      continue;
    }
    const total = duration || 0;
    if (!total) {
      return fail('vad_duration_required', 'silencedetect 需要总时长才能算出最后一段语音，请传 duration', { warnings, duration });
    }
    const parsed = parseSilenceDetect(text, total);
    if (!parsed.speech.length) {
      if (want !== 'auto') return fail('vad_empty', '整段没有检测到语音', { warnings, duration });
      continue;
    }
    return { ok: true, engine, speech: parsed.speech, silences: parsed.silences, duration: total, warnings };
  }

  return fail('vad_missing', VAD_MISSING_HINT, { warnings, duration });
}

/** 语音区间的补集 = 静音区间 */
function complement(speech: SpeechRange[], duration: number): SpeechRange[] {
  const out: SpeechRange[] = [];
  let cursor = 0;
  for (const item of normalizeRanges(speech)) {
    if (item.start > cursor) out.push({ start: cursor, end: item.start });
    cursor = Math.max(cursor, item.end);
  }
  if (duration > cursor) out.push({ start: cursor, end: duration });
  return out;
}

export interface AsrSegment {
  start: number;
  end: number;
  text: string;
}

export interface AlignedCuts {
  cuts: Array<{ time: number; text: string }>;
  /** 落在静音里被判为幻觉、已丢弃的条数 */
  dropped: number;
  /** 因夹取而微调过时间的条数 */
  clamped: number;
}

/**
 * 把 ASR 段对齐到 VAD 语音区间，产出切点。
 *
 * 规则（都很保守，宁少切不乱切）：
 * 1. 段中心落在任何静音区间 → 判为幻觉，丢弃
 * 2. 段起点不在语音区间内 → 夹到该段所属语音区间的起点
 * 3. 第一个切点仍取第一条之后的段（首段不需要切）；相邻切点 <0.05s 去重
 * 4. 超出 [0, duration-0.05] 的切点丢弃
 */
export function alignCuts(segments: AsrSegment[], speech: SpeechRange[], duration: number): AlignedCuts {
  const ranges = normalizeRanges(speech);
  const inSpeech = (time: number): SpeechRange | null => ranges.find((item) => time >= item.start - 0.02 && time <= item.end + 0.02) ?? null;
  const cuts: Array<{ time: number; text: string }> = [];
  let dropped = 0;
  let clamped = 0;

  segments.forEach((seg, index) => {
    const center = (seg.start + seg.end) / 2;
    const host = inSpeech(seg.start) ?? inSpeech(center);
    if (!host) {
      dropped += 1;
      return;
    }
    if (index === 0) return; // 首段起点即素材开头，不需要切
    let time = seg.start;
    if (!inSpeech(time)) {
      time = host.start;
      clamped += 1;
    }
    time = Number(time.toFixed(3));
    if (time <= 0.05) return;
    if (duration > 0 && time >= duration - 0.05) return;
    if (cuts.length && time - cuts[cuts.length - 1].time <= 0.05) return;
    cuts.push({ time, text: seg.text });
  });

  return { cuts, dropped, clamped };
}
