import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 统一 ASR 抽象（卡片 2）
 *
 * 背景：项目里本来就有两条识别链路——
 *   ① faster-whisper（`asr` 能力包 + scripts/media/asr.py，main.ts 的 asr:run / stage:asr / 智能切分都在用）
 *   ② whisper.cpp（2027-01-02 为「助手能读音频内容」新加的主进程实现）
 * 两条各自定位模型、各自拼命令，结果是：装了能力包的机器走 ①，没装 Python 的机器两条都不通。
 *
 * 这里把「用哪个引擎、模型在哪、怎么跑、结果怎么解析」收口成一份实现：
 *   - 引擎顺序：faster-whisper 优先（精度更好、已随能力包分发）→ whisper.cpp 兜底（无 Python 也能跑）
 *   - 所有外部进程都通过 runners 注入，门禁可注入假执行器断言三条路径
 *   - 两条链路都不通时**返回可读错误**，绝不返回"成功但空结果"
 *
 * 本模块不依赖 Electron，可在 tsx 门禁里直接跑。
 */

export type AsrEngine = 'auto' | 'faster-whisper' | 'whisper.cpp';

/** 一条字幕，时间单位统一为秒 */
export interface AsrCue {
  start: number;
  end: number;
  text: string;
}

export interface AsrRun {
  ok: boolean;
  logs: string[];
  timedOut?: boolean;
}

export interface AsrRunners {
  /** 跑 faster-whisper（main.ts 注入 spawnPython 包装）：直接吃原文件，产出 SRT */
  fasterWhisper?: (input: string, outSrt: string, model: string, language: string) => Promise<AsrRun>;
  /** 抽 16k 单声道 wav（mediaKit 注入 ffmpeg）：whisper.cpp 只吃 wav */
  extractAudio?: (input: string, wav: string) => Promise<AsrRun>;
  /** 跑任意可执行并收集日志（mediaKit 注入 runProc） */
  runProc?: (bin: string, args: string[], timeoutMs: number) => Promise<AsrRun>;
  /** faster-whisper 模型目录（main.ts 注入能力包定位结果） */
  modelDir?: () => string;
  /** whisper.cpp 可执行与模型定位（默认按环境变量/PATH 探测） */
  whisper?: () => { bin: string | null; model: string | null };
}

let runners: AsrRunners = {};

/** 注入真实执行器（main.ts / mediaKit 各注入自己那部分，缺哪个就少一条链路） */
export function configureAsr(next: AsrRunners): void {
  runners = { ...runners, ...next };
}

/** 门禁用：清掉注入，回到"未注入"状态 */
export function resetAsr(): void {
  runners = {};
}

export const ASR_MISSING_HINT = [
  '没有可用的语音识别引擎。两种装法任选其一：',
  '① 安装 asr 能力包（faster-whisper，精度更好），装好后模型在 <数据目录>/packs/asr/；',
  '② 或安装 whisper.cpp：把 whisper-cli.exe 路径写进环境变量 QUANFRAME_WHISPER_BIN，',
  '   模型（ggml-base.bin 等）写进 QUANFRAME_WHISPER_MODEL，或放到 <数据目录>/models/whisper/ 下。',
].join('');

/** 从候选目录里挑第一个真的含 model.bin 的（能力包 / 打包内置 / 开发态 assets） */
export function pickModelDir(candidates: string[]): string {
  return (
    candidates.find((dir) => {
      try {
        return Boolean(dir) && fs.existsSync(path.join(dir, 'model.bin'));
      } catch {
        return false;
      }
    }) || ''
  );
}

/** 先看环境变量，再按常见命令名探 PATH；spawnSync 没有 error 就说明命令存在（退出码非 0 也算存在） */
function findWhisperBin(): string | null {
  for (const key of ['QUANFRAME_WHISPER_BIN', 'MCODEX_WHISPER_BIN']) {
    const value = String(process.env[key] ?? '').trim();
    if (value && fs.existsSync(value)) return value;
  }
  for (const name of ['whisper-cli', 'whisper-cli.exe', 'whisper', 'whisper.exe']) {
    try {
      const res = spawnSync(name, ['--help'], { windowsHide: true, timeout: 8000 });
      if (!res.error) return name;
    } catch {
      // 命令不存在会抛在 spawnSync 内部，继续试下一个名字
    }
  }
  return null;
}

/** 模型：环境变量优先，其次 <数据目录>/models/whisper 下的第一个 .bin */
function findWhisperModel(dataDir?: string): string | null {
  for (const key of ['QUANFRAME_WHISPER_MODEL', 'MCODEX_WHISPER_MODEL']) {
    const value = String(process.env[key] ?? '').trim();
    if (value && fs.existsSync(value)) return value;
  }
  const dirs = [
    dataDir ? path.join(dataDir, 'models', 'whisper') : '',
    path.join(os.homedir(), '.quanframe', 'models', 'whisper'),
  ].filter(Boolean);
  for (const dir of dirs) {
    try {
      const hit = fs
        .readdirSync(dir)
        .filter((name) => name.toLowerCase().endsWith('.bin'))
        .sort()[0];
      if (hit) return path.join(dir, hit);
    } catch {
      // 目录不存在就是没装
    }
  }
  return null;
}

export interface WhisperStatus {
  ok: boolean;
  bin: string | null;
  model: string | null;
  reason: string;
}

export function whisperStatus(dataDir?: string): WhisperStatus {
  const found = runners.whisper ? runners.whisper() : { bin: findWhisperBin(), model: findWhisperModel(dataDir) };
  const ok = Boolean(found.bin && found.model);
  return {
    ok,
    bin: found.bin,
    model: found.model,
    reason: ok
      ? `whisper.cpp 可用：${path.basename(String(found.bin))} + ${path.basename(String(found.model))}`
      : 'whisper.cpp 未安装（缺可执行或模型）',
  };
}

export interface AsrStatus {
  fasterWhisper: { ok: boolean; model: string; reason: string };
  whisperCpp: WhisperStatus;
  /** auto 模式下会先试哪个引擎；都为 false 时是 null */
  preferred: 'faster-whisper' | 'whisper.cpp' | null;
}

export function detectAsr(dataDir?: string): AsrStatus {
  const model = runners.modelDir ? runners.modelDir() : '';
  const faster = {
    ok: Boolean(model) && typeof runners.fasterWhisper === 'function',
    model,
    reason: model
      ? `faster-whisper 可用：${path.basename(model)}`
      : 'faster-whisper 不可用（没有 asr 能力包模型或缺少 Python 执行器）',
  };
  const cpp = whisperStatus(dataDir);
  return { fasterWhisper: faster, whisperCpp: cpp, preferred: faster.ok ? 'faster-whisper' : cpp.ok ? 'whisper.cpp' : null };
}

/**
 * 解析 SRT 成 cues。
 * 时间码可能是 `00:00:01,000 --> 00:00:03,500`（标准）或带点号的毫秒，两种都吃。
 */
export function parseSrt(text: string): AsrCue[] {
  const cues: AsrCue[] = [];
  const blocks = String(text || '').replace(/\r\n/g, '\n').split(/\n{2,}/);
  const toSeconds = (raw: string): number => {
    const hit = raw.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/);
    if (!hit) return Number.NaN;
    const [, h, m, s, ms] = hit;
    return Number(h || 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms.padEnd(3, '0')) / 1000;
  };
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim() !== '');
    if (lines.length < 2) continue;
    const timeLine = lines.find((line) => line.includes('-->'));
    if (!timeLine) continue;
    const [from, to] = timeLine.split('-->');
    const start = toSeconds(from || '');
    const end = toSeconds((to || '').trim().split(/\s+/)[0] || '');
    const content = lines.slice(lines.indexOf(timeLine) + 1).join('\n').trim();
    if (!content || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    cues.push({ start, end, text: content });
  }
  return cues.sort((a, b) => a.start - b.start);
}

/**
 * 解析 whisper.cpp 的 JSON 产出。
 * 主格式是 offsets（毫秒）+ transcription[]；同时兼容 openai-whisper 的 segments（秒），
 * 因为用户常把手上的 json 直接喂进来。
 */
export function cuesFromWhisperJson(raw: string): AsrCue[] {
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    return [];
  }
  const out: AsrCue[] = [];
  const push = (start: unknown, end: unknown, text: unknown): void => {
    const line = typeof text === 'string' ? text.trim() : '';
    const from = Number(start);
    const to = Number(end);
    if (!line || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) return;
    out.push({ start: from, end: to, text: line });
  };
  for (const item of Array.isArray(json?.transcription) ? json.transcription : []) {
    const offsets = item?.offsets ?? {};
    if (Number.isFinite(Number(offsets.from)) && Number.isFinite(Number(offsets.to))) {
      push(Number(offsets.from) / 1000, Number(offsets.to) / 1000, item?.text);
    }
  }
  for (const item of Array.isArray(json?.segments) ? json.segments : []) {
    push(item?.start, item?.end, item?.text);
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface TranscribeOptions {
  language?: string;
  /** auto：faster-whisper 优先，失败回落 whisper.cpp；显式指定则不回落（按用户要求如实报错） */
  engine?: AsrEngine;
  /** 转写预算，默认 10 分钟 */
  timeoutMs?: number;
  /** whisper.cpp 模型自动发现的数据目录 */
  dataDir?: string;
}

export interface TranscribeResult {
  ok: boolean;
  engine: 'faster-whisper' | 'whisper.cpp' | '';
  cues: AsrCue[];
  logs: string[];
  /** 回落过程中的说明，会原样带给模型，方便它判断"为什么用了兜底引擎" */
  warnings: string[];
  error?: { code: string; hint: string };
}

const fail = (code: string, hint: string, extra?: Partial<TranscribeResult>): TranscribeResult => ({
  ok: false,
  engine: '',
  cues: [],
  logs: extra?.logs ?? [],
  warnings: extra?.warnings ?? [],
  error: { code, hint },
});

/** 临时目录里的一次性产物，无论成败都要清 */
function cleanup(files: string[]): void {
  for (const file of files) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // 系统临时目录会自己回收
    }
  }
}

/**
 * 统一转写入口。
 *
 * 引擎行为：
 *   - `auto`：faster-whisper → whisper.cpp 依次尝试，每一步失败的原因都进 warnings
 *   - 显式引擎：只跑那一个，不可用或失败就如实报错，**不偷偷换引擎**
 *   - 全部不可用：返回 `asr_missing` + 安装指引
 *   - 跑通了但结果为空：返回 `asr_empty`（音频没人声），不能当成功
 */
export async function transcribe(input: string, options: TranscribeOptions = {}): Promise<TranscribeResult> {
  if (!input || !fs.existsSync(input)) return fail('asr_input_missing', `找不到要识别的文件：${input || '(空)'}`);
  const language = String(options.language ?? 'auto').trim() || 'auto';
  const want = options.engine ?? 'auto';
  const timeoutMs = Math.min(1_800_000, Math.max(60_000, options.timeoutMs ?? 600_000));
  const status = detectAsr(options.dataDir);
  const warnings: string[] = [];
  const logs: string[] = [];
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const temp: string[] = [];

  const order: Array<'faster-whisper' | 'whisper.cpp'> = want === 'auto' ? ['faster-whisper', 'whisper.cpp'] : [want];

  for (const engine of order) {
    if (engine === 'faster-whisper') {
      if (!status.fasterWhisper.ok) {
        warnings.push(status.fasterWhisper.reason);
        if (want !== 'auto') return fail('asr_engine_unavailable', status.fasterWhisper.reason, { warnings, logs });
        continue;
      }
      const outSrt = path.join(os.tmpdir(), `qf-asr-${stamp}.srt`);
      temp.push(outSrt);
      const run = await runners.fasterWhisper!(input, outSrt, status.fasterWhisper.model, language);
      logs.push(...run.logs);
      if (!run.ok) {
        warnings.push(`faster-whisper 执行失败${run.timedOut ? '（超时）' : ''}`);
        if (want !== 'auto') return fail('asr_failed', 'faster-whisper 执行失败', { warnings, logs });
        continue;
      }
      const cues = fs.existsSync(outSrt) ? parseSrt(fs.readFileSync(outSrt, 'utf8')) : [];
      if (cues.length) {
        cleanup(temp);
        return { ok: true, engine, cues, logs, warnings };
      }
      warnings.push('faster-whisper 没有产出可用字幕');
      if (want !== 'auto') {
        cleanup(temp);
        return fail('asr_empty', 'faster-whisper 跑通了但结果为空：音频里可能没有人声，或语言参数不匹配', { warnings, logs });
      }
      continue;
    }

    // whisper.cpp：必须先抽 16k 单声道 wav
    if (!status.whisperCpp.ok) {
      warnings.push(status.whisperCpp.reason);
      if (want !== 'auto') return fail('asr_engine_unavailable', status.whisperCpp.reason, { warnings, logs });
      continue;
    }
    if (!runners.extractAudio || !runners.runProc) {
      warnings.push('whisper.cpp 缺少音频抽取或进程执行器（主进程未接入）');
      if (want !== 'auto') return fail('asr_engine_unavailable', '主进程没有接入音频抽取能力', { warnings, logs });
      continue;
    }
    const wav = path.join(os.tmpdir(), `qf-asr-${stamp}.wav`);
    const base = path.join(os.tmpdir(), `qf-asr-${stamp}`);
    temp.push(wav, `${base}.json`, `${base}.srt`, `${base}.txt`, `${base}.vtt`);
    const audio = await runners.extractAudio(input, wav);
    logs.push(...audio.logs);
    if (!audio.ok || !fs.existsSync(wav)) {
      warnings.push('抽音轨失败：可能没有音轨，或文件损坏');
      if (want !== 'auto') {
        cleanup(temp);
        return fail('audio_extract_failed', '从输入里抽音轨失败：可能没有音轨，或文件损坏', { warnings, logs });
      }
      continue;
    }
    const run = await runners.runProc(
      String(status.whisperCpp.bin),
      ['-m', String(status.whisperCpp.model), '-f', wav, '-oj', '-of', base, '-l', language],
      timeoutMs,
    );
    logs.push(...run.logs);
    if (!run.ok) {
      warnings.push(`whisper.cpp 执行失败${run.timedOut ? '（超时）' : ''}`);
      if (want !== 'auto') {
        cleanup(temp);
        return fail(run.timedOut ? 'asr_timeout' : 'asr_failed', 'whisper.cpp 转写失败', { warnings, logs });
      }
      continue;
    }
    const jsonPath = `${base}.json`;
    if (!fs.existsSync(jsonPath)) {
      warnings.push('whisper.cpp 没有产出 JSON（检查版本是否支持 -oj）');
      if (want !== 'auto') {
        cleanup(temp);
        return fail('asr_no_output', 'whisper.cpp 没有产出 JSON：请确认所用版本支持 -oj', { warnings, logs });
      }
      continue;
    }
    const cues = cuesFromWhisperJson(fs.readFileSync(jsonPath, 'utf8'));
    if (!cues.length) {
      warnings.push('whisper.cpp 结果为空');
      if (want !== 'auto') {
        cleanup(temp);
        return fail('asr_empty', 'whisper.cpp 跑通了但结果为空：音频里可能没有人声，或语言参数不匹配', { warnings, logs });
      }
      continue;
    }
    cleanup(temp);
    return { ok: true, engine, cues, logs, warnings };
  }

  cleanup(temp);
  return fail('asr_missing', ASR_MISSING_HINT, { warnings, logs });
}
